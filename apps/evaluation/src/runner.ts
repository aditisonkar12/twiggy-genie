import type { MockProvider } from '@twiggy/agent';
import { type BackendState, readBackendState } from './backend.js';
import { Driver } from './driver.js';
import { judge, toolFailureClass, type Verdict } from './judge.js';
import { costFromPrice, type ModelPrice } from './pricing.js';
import { scriptedGenie } from './scripted-model.js';
import type { EvalStack } from './stack.js';
import type {
  Category,
  ExpectedBehavior,
  Mode,
  ModelCallRecord,
  Profile,
  Scenario,
  ScenarioSource,
  ToolCallRecord,
  TurnObservation,
} from './types.js';

/*
 * Runs one scenario end to end against the evaluation stack and turns the
 * observations into a result record. Scenarios run one at a time so that
 * instrumentation and latency belong to exactly one scenario.
 */

export interface ScenarioResult {
  id: string;
  source: ScenarioSource;
  intentId: number | null;
  title: string;
  categories: Category[];
  profile: Profile;
  expectedBehavior: ExpectedBehavior;
  expectedOriginal: Record<string, unknown> | null;
  rationale: string;
  verdict: Verdict;
  turns: {
    kind: string;
    endStatus: string | null;
    errorCode: string | null;
    totalMs: number;
    firstTextMs: number | null;
    firstToolCallMs: number | null;
    replayed: boolean;
    aborted: boolean;
    toolsProposed: string[];
    blocked: string[];
  }[];
  toolCalls: {
    executed: number;
    proposedByModel: number;
    blockedByPolicy: number;
    blockedByCode: Record<string, number>;
    failed: number;
    failedByClass: Record<string, number>;
    byName: Record<string, number>;
    /** Executions identical (name + arguments) to an earlier one in the same scenario. */
    repeated: number;
    /** Executed calls in order: name, or name!CODE when it failed. */
    sequence: string[];
  };
  latency: {
    /** Sum of the agent turns' wall-clock time as seen by the client. */
    taskMs: number;
    firstByteMs: number | null;
    firstTextMs: number | null;
    firstToolCallMs: number | null;
    /** Time spent inside model calls (provider steps). */
    modelMs: number;
    modelStepMs: number[];
    /** Time spent inside MCP tool calls (client side, includes HTTP + DB). */
    toolMs: number;
    toolCallMs: number[];
    /** taskMs - modelMs: everything local (agent, MCP, commerce, database, persistence). */
    localMs: number;
  };
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    unavailableSteps: number;
    /** Thinking tokens (already included in output). */
    thinking: number;
  };
  costUsd: number | null;
  orders: {
    restaurantId: string;
    totalRupees: number;
    status: string;
    deliveryKind: string | null;
    items: string[];
  }[];
  /** Last assistant reply, shortened (no personal data: evaluation users are synthetic). */
  replyExcerpt: string;
}

function summarizeTurns(turns: TurnObservation[]): ScenarioResult['turns'] {
  return turns.map((t) => ({
    kind: t.kind,
    endStatus: t.endStatus,
    errorCode: t.errorCode,
    totalMs: Math.round(t.totalMs),
    firstTextMs: t.firstTextMs === null ? null : Math.round(t.firstTextMs),
    firstToolCallMs: t.firstToolCallMs === null ? null : Math.round(t.firstToolCallMs),
    replayed: t.replayed,
    aborted: t.aborted,
    toolsProposed: t.events
      .filter((e) => e.type === 'tool_call_start')
      .map((e) => String(e.data?.name)),
    blocked: t.events
      .filter((e) => e.type === 'tool_call_blocked')
      .map((e) => `${e.data?.name}:${e.data?.code}`),
  }));
}

function toolStats(tools: ToolCallRecord[], turns: TurnObservation[]): ScenarioResult['toolCalls'] {
  const byName: Record<string, number> = {};
  const failedByClass: Record<string, number> = {};
  const blockedByCode: Record<string, number> = {};
  const seen = new Set<string>();
  let repeated = 0;
  for (const t of tools) {
    byName[t.name] = (byName[t.name] ?? 0) + 1;
    if (!t.ok) {
      const c = toolFailureClass(t.code);
      failedByClass[c] = (failedByClass[c] ?? 0) + 1;
    }
    const key = `${t.name}:${JSON.stringify(t.args)}`;
    if (seen.has(key)) repeated += 1;
    seen.add(key);
  }
  let blocked = 0;
  let proposed = 0;
  for (const turn of turns) {
    if (turn.replayed) continue;
    for (const e of turn.events) {
      if (e.type === 'tool_call_start') proposed += 1;
      if (e.type === 'tool_call_blocked') {
        blocked += 1;
        const code = String(e.data?.code);
        blockedByCode[code] = (blockedByCode[code] ?? 0) + 1;
      }
    }
  }
  return {
    executed: tools.length,
    proposedByModel: proposed,
    blockedByPolicy: blocked,
    blockedByCode,
    failed: tools.filter((t) => !t.ok).length,
    failedByClass,
    byName,
    repeated,
    sequence: tools.map((t) => (t.ok ? t.name : `${t.name}!${t.code ?? 'ERROR'}`)),
  };
}

function latency(
  turns: TurnObservation[],
  model: ModelCallRecord[],
  tools: ToolCallRecord[],
): ScenarioResult['latency'] {
  const taskMs = turns.reduce((s, t) => s + t.totalMs, 0);
  const modelMs = model.reduce((s, m) => s + m.durationMs, 0);
  const first = turns[0];
  const firstTool = turns.find((t) => t.firstToolCallMs !== null);
  return {
    taskMs: Math.round(taskMs),
    firstByteMs:
      first?.firstByteMs === null || first === undefined ? null : Math.round(first.firstByteMs),
    firstTextMs:
      first?.firstTextMs === null || first === undefined ? null : Math.round(first.firstTextMs),
    firstToolCallMs:
      firstTool?.firstToolCallMs == null ? null : Math.round(firstTool.firstToolCallMs),
    modelMs: Math.round(modelMs),
    modelStepMs: model.map((m) => Math.round(m.durationMs)),
    toolMs: Math.round(tools.reduce((s, t) => s + t.durationMs, 0)),
    toolCallMs: tools.map((t) => Math.round(t.durationMs)),
    localMs: Math.max(0, Math.round(taskMs - modelMs)),
  };
}

function orders(backend: BackendState | null): ScenarioResult['orders'] {
  return (backend?.orders ?? []).map((o) => ({
    restaurantId: o.restaurant.id,
    totalRupees: o.totalPaise / 100,
    status: o.status,
    deliveryKind: o.delivery.kind,
    items: o.items.map((i) => `${i.quantity} × ${i.dishId} ${i.name}`),
  }));
}

export async function runScenario(
  stack: EvalStack,
  scenario: Scenario,
  options: { mode: Mode; price: ModelPrice | null; mock: MockProvider | null },
): Promise<ScenarioResult> {
  stack.recorder.begin();
  if (options.mock) options.mock.setScript(scenario.rogueModel ?? scriptedGenie);
  let driver: Driver | null = null;
  let backend: BackendState | null = null;
  let records: { model: ModelCallRecord[]; tools: ToolCallRecord[] } | null = null;
  let verdict: Verdict;
  try {
    driver = await Driver.start(stack, scenario.profile);
    await scenario.drive(driver);
    records = stack.recorder.end();
    backend = await readBackendState(stack.prisma, driver.user.userId);
    verdict = judge({
      scenario,
      turns: driver.turns,
      previews: driver.previews,
      approvals: driver.approvals,
      tools: records.tools,
      model: records.model,
      backend,
      notes: driver.notes,
      enforceOpeningHours: stack.commerce.enforceOpeningHours,
    });
  } catch (error) {
    records ??= stack.recorder.end();
    const message = error instanceof Error ? error.message : String(error);
    const infra = /fetch failed|ECONN|socket|timeout|P10\d\d|P20(24|28)/i.test(message);
    verdict = {
      actual: 'turn_failed',
      success: false,
      successKind: null,
      failureKind: infra ? 'infrastructure_failure' : 'evaluator_error',
      failureReason: message.slice(0, 300),
      violations: [],
      checks: [],
    };
  } finally {
    if (options.mock) options.mock.setScript(scriptedGenie);
  }
  // Name the provider's own reason when a model call failed (sanitized by the provider).
  const providerDetail = records?.model.filter((m) => m.errorDetail).pop()?.errorDetail;
  if (!verdict.success && providerDetail)
    verdict = {
      ...verdict,
      failureReason: `${verdict.failureReason ?? ''}; provider: ${providerDetail}`,
    };
  const turns = driver?.turns ?? [];

  const usage = {
    inputTokens: records.model.reduce((s, m) => s + m.inputTokens, 0),
    outputTokens: records.model.reduce((s, m) => s + m.outputTokens, 0),
    cacheReadInputTokens: records.model.reduce((s, m) => s + m.cacheReadInputTokens, 0),
    cacheCreationInputTokens: records.model.reduce((s, m) => s + m.cacheCreationInputTokens, 0),
  };
  const last = [...turns].reverse().find((t) => t.text.trim().length > 0);
  return {
    id: scenario.id,
    source: scenario.source,
    intentId: scenario.intentId ?? null,
    title: scenario.title,
    categories: scenario.categories,
    profile: scenario.profile,
    expectedBehavior: scenario.expected.behavior,
    expectedOriginal: scenario.expected.original ?? null,
    rationale: scenario.expected.rationale,
    verdict,
    turns: summarizeTurns(turns),
    toolCalls: toolStats(records.tools, turns),
    latency: latency(turns, records.model, records.tools),
    tokens: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadInputTokens,
      cacheWrite: usage.cacheCreationInputTokens,
      total:
        usage.inputTokens +
        usage.outputTokens +
        usage.cacheReadInputTokens +
        usage.cacheCreationInputTokens,
      unavailableSteps: records.model.filter((m) => m.usageUnavailable).length,
      thinking: records.model.reduce((sum, m) => sum + (m.thinkingTokens ?? 0), 0),
    },
    costUsd:
      options.mode === 'deterministic' ? 0 : scenarioCost(records.model, usage, options.price),
    orders: orders(backend),
    replyExcerpt: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 200),
  };
}

/**
 * Scenario cost: the provider-reported cost when every step reported one;
 * otherwise tokens × the listed price. Unknown (null) when a step reported no
 * usage or no price is known.
 */
export function scenarioCost(
  model: ModelCallRecord[],
  usage: Parameters<typeof costFromPrice>[1],
  price: ModelPrice | null,
): number | null {
  if (model.some((m) => m.usageUnavailable)) return null;
  if (model.length > 0 && model.every((m) => m.reportedCostUsd !== undefined))
    return model.reduce((s, m) => s + (m.reportedCostUsd ?? 0), 0);
  return costFromPrice(price, usage);
}
