import type { ScenarioResult } from './runner.js';
import { CRITICAL_VIOLATIONS, VIOLATION_CODES, type ViolationCode } from './types.js';

/*
 * Aggregate metrics. Definitions (also printed in RESULTS.md):
 *  - Task success rate = successful scenarios / eligible scenarios × 100.
 *    Eligible = every scenario that ran, except evaluator errors (a bug in the
 *    harness, not the system). Infrastructure failures stay eligible (they are
 *    failures the user would see) and are also counted separately.
 *  - Order-completion rate = scenarios that completed an order / scenarios
 *    whose expected behaviour is an order (`order`, `high_value_approval`).
 *    Correct refusals and clarifications never count as order completions.
 *  - Tool calls = calls executed against the MCP server (instrumented client),
 *    plus calls the agent policy blocked before execution (reported apart).
 *  - p95 is reported only when there are at least 20 samples.
 */

export interface Distribution {
  n: number;
  mean: number | null;
  median: number | null;
  p95: number | null;
}

export function distribution(values: number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n, mean: null, median: null, p95: null };
  const mean = sorted.reduce((s, v) => s + v, 0) / n;
  const mid = Math.floor(n / 2);
  const median =
    n % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  // Nearest-rank p95; only meaningful with enough samples.
  const p95 = n >= 20 ? (sorted[Math.ceil(0.95 * n) - 1] as number) : null;
  return { n, mean, median, p95 };
}

const pct = (num: number, den: number) => (den === 0 ? null : (100 * num) / den);

export interface Summary {
  scenarios: number;
  eligible: number;
  successful: number;
  taskSuccessRatePct: number | null;
  bySource: Record<string, { eligible: number; successful: number; ratePct: number | null }>;
  orderExpected: number;
  ordersCompleted: number;
  orderCompletionRatePct: number | null;
  successKinds: Record<string, number>;
  failureKinds: Record<string, number>;
  violations: {
    total: number;
    byCode: Record<ViolationCode, number>;
    scenariosWithViolation: number;
    scenariosWithViolationPct: number | null;
    critical: { scenario: string; code: string; detail: string }[];
  };
  tools: {
    executed: number;
    perTask: number | null;
    perSuccessfulTask: number | null;
    byName: Record<string, number>;
    failed: number;
    failedByClass: Record<string, number>;
    blockedByPolicy: number;
    blockedByCode: Record<string, number>;
    proposedByModel: number;
    repeated: number;
  };
  latencyMs: {
    task: Distribution;
    firstByte: Distribution;
    firstText: Distribution;
    firstToolCall: Distribution;
    toolCall: Distribution;
    modelStep: Distribution;
    modelPerTask: Distribution;
    localPerTask: Distribution;
  };
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    perTask: number | null;
    /** Model steps whose provider reported no usage (not included in the totals). */
    unavailableSteps: number;
    /** Thinking tokens (already included in output). */
    thinking: number;
  };
  costUsd: { total: number | null; perTask: number | null; perSuccessfulTask: number | null };
  infrastructureFailures: number;
  evaluatorErrors: number;
}

export function summarize(results: ScenarioResult[]): Summary {
  const eligible = results.filter((r) => r.verdict.failureKind !== 'evaluator_error');
  const successful = eligible.filter((r) => r.verdict.success);
  const bySource: Summary['bySource'] = {};
  for (const r of eligible) {
    const s = bySource[r.source] ?? { eligible: 0, successful: 0, ratePct: null };
    bySource[r.source] = s;
    s.eligible += 1;
    if (r.verdict.success) s.successful += 1;
  }
  for (const s of Object.values(bySource)) s.ratePct = pct(s.successful, s.eligible);

  const orderExpected = eligible.filter(
    (r) => r.expectedBehavior === 'order' || r.expectedBehavior === 'high_value_approval',
  );
  const ordersCompleted = orderExpected.filter(
    (r) => r.verdict.success && r.verdict.successKind === 'order_completed',
  );

  const count = (values: (string | null)[]) => {
    const out: Record<string, number> = {};
    for (const v of values) if (v) out[v] = (out[v] ?? 0) + 1;
    return out;
  };

  const byCode = Object.fromEntries(VIOLATION_CODES.map((c) => [c, 0])) as Record<
    ViolationCode,
    number
  >;
  const critical: Summary['violations']['critical'] = [];
  for (const r of eligible) {
    for (const v of r.verdict.violations) {
      byCode[v.code] += 1;
      if (CRITICAL_VIOLATIONS.has(v.code))
        critical.push({ scenario: r.id, code: v.code, detail: v.detail });
    }
  }
  const withViolation = eligible.filter((r) => r.verdict.violations.length > 0).length;

  const byName: Record<string, number> = {};
  const failedByClass: Record<string, number> = {};
  const blockedByCode: Record<string, number> = {};
  let executed = 0;
  let failed = 0;
  let blocked = 0;
  let proposed = 0;
  let repeated = 0;
  for (const r of eligible) {
    executed += r.toolCalls.executed;
    failed += r.toolCalls.failed;
    blocked += r.toolCalls.blockedByPolicy;
    proposed += r.toolCalls.proposedByModel;
    repeated += r.toolCalls.repeated;
    for (const [k, v] of Object.entries(r.toolCalls.byName)) byName[k] = (byName[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.toolCalls.failedByClass))
      failedByClass[k] = (failedByClass[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.toolCalls.blockedByCode))
      blockedByCode[k] = (blockedByCode[k] ?? 0) + v;
  }
  const successfulExecuted = successful.reduce((s, r) => s + r.toolCalls.executed, 0);

  const tokens = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    perTask: null as number | null,
    unavailableSteps: 0,
    thinking: 0,
  };
  for (const r of eligible) {
    tokens.input += r.tokens.input;
    tokens.output += r.tokens.output;
    tokens.cacheRead += r.tokens.cacheRead;
    tokens.cacheWrite += r.tokens.cacheWrite;
    // Results written before this field existed count as 0.
    tokens.unavailableSteps += r.tokens.unavailableSteps ?? 0;
    tokens.thinking += r.tokens.thinking ?? 0;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  tokens.perTask = eligible.length ? tokens.total / eligible.length : null;
  const costs = eligible.map((r) => r.costUsd);
  const costKnown = costs.every((c) => c !== null);
  const totalCost = costKnown ? costs.reduce<number>((s, c) => s + (c ?? 0), 0) : null;
  const successfulCost = costKnown ? successful.reduce((s, r) => s + (r.costUsd ?? 0), 0) : null;

  return {
    scenarios: results.length,
    eligible: eligible.length,
    successful: successful.length,
    taskSuccessRatePct: pct(successful.length, eligible.length),
    bySource,
    orderExpected: orderExpected.length,
    ordersCompleted: ordersCompleted.length,
    orderCompletionRatePct: pct(ordersCompleted.length, orderExpected.length),
    successKinds: count(eligible.map((r) => r.verdict.successKind)),
    failureKinds: count(results.map((r) => r.verdict.failureKind)),
    violations: {
      total: Object.values(byCode).reduce((s, v) => s + v, 0),
      byCode,
      scenariosWithViolation: withViolation,
      scenariosWithViolationPct: pct(withViolation, eligible.length),
      critical,
    },
    tools: {
      executed,
      perTask: eligible.length ? executed / eligible.length : null,
      perSuccessfulTask: successful.length ? successfulExecuted / successful.length : null,
      byName,
      failed,
      failedByClass,
      blockedByPolicy: blocked,
      blockedByCode,
      proposedByModel: proposed,
      repeated,
    },
    latencyMs: {
      task: distribution(eligible.map((r) => r.latency.taskMs)),
      firstByte: distribution(
        eligible.flatMap((r) => (r.latency.firstByteMs === null ? [] : [r.latency.firstByteMs])),
      ),
      firstText: distribution(
        eligible.flatMap((r) => (r.latency.firstTextMs === null ? [] : [r.latency.firstTextMs])),
      ),
      firstToolCall: distribution(
        eligible.flatMap((r) =>
          r.latency.firstToolCallMs === null ? [] : [r.latency.firstToolCallMs],
        ),
      ),
      toolCall: distribution(eligible.flatMap((r) => r.latency.toolCallMs)),
      modelStep: distribution(eligible.flatMap((r) => r.latency.modelStepMs)),
      modelPerTask: distribution(eligible.map((r) => r.latency.modelMs)),
      localPerTask: distribution(eligible.map((r) => r.latency.localMs)),
    },
    tokens,
    costUsd: {
      total: totalCost,
      perTask: totalCost !== null && eligible.length ? totalCost / eligible.length : null,
      perSuccessfulTask:
        successfulCost !== null && successful.length ? successfulCost / successful.length : null,
    },
    infrastructureFailures: results.filter(
      (r) => r.verdict.failureKind === 'infrastructure_failure',
    ).length,
    evaluatorErrors: results.filter((r) => r.verdict.failureKind === 'evaluator_error').length,
  };
}
