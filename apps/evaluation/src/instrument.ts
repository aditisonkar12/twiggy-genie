import { connectMcp, type LlmProvider, type McpToolClient } from '@twiggy/agent';
import type { ModelCallRecord, ToolCallRecord } from './types.js';

/*
 * Instrumentation around the REAL components. Nothing here changes behaviour:
 * the provider wrapper forwards every step to the configured provider and the
 * MCP wrapper forwards every call to the real MCP client (over HTTP to the
 * real /mcp endpoint). They only record what happened and how long it took.
 * Scenarios run one at a time, so records go to the scenario that is active.
 */

const REDACTED_ARGS = new Set(['confirmation_id', 'idempotency_key']);

export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, REDACTED_ARGS.has(k) ? '[redacted]' : v]),
  );
}

export class Recorder {
  private active: { model: ModelCallRecord[]; tools: ToolCallRecord[] } | null = null;
  /** Index of the user turn being processed (set by the driver before each message). */
  turn = 0;

  begin(): void {
    this.active = { model: [], tools: [] };
    this.turn = 0;
  }

  end(): { model: ModelCallRecord[]; tools: ToolCallRecord[] } {
    const records = this.active ?? { model: [], tools: [] };
    this.active = null;
    return records;
  }

  model(record: Omit<ModelCallRecord, 'turn'>): void {
    this.active?.model.push({ ...record, turn: this.turn });
  }

  tool(record: Omit<ToolCallRecord, 'turn'>): void {
    this.active?.tools.push({ ...record, turn: this.turn });
  }
}

/** Wraps the configured provider: same requests, same results; records latency and token usage. */
export function instrumentProvider(inner: LlmProvider, recorder: Recorder): LlmProvider {
  return {
    name: inner.name,
    model: inner.model,
    async step(request, onText) {
      const started = performance.now();
      try {
        const step = await inner.step(request, onText);
        recorder.model({
          durationMs: performance.now() - started,
          inputTokens: step.usage.inputTokens,
          outputTokens: step.usage.outputTokens,
          cacheReadInputTokens: step.usage.cacheReadInputTokens ?? 0,
          cacheCreationInputTokens: step.usage.cacheCreationInputTokens ?? 0,
          ...(step.usage.costUsd !== undefined ? { reportedCostUsd: step.usage.costUsd } : {}),
          ...(step.usage.thinkingTokens !== undefined
            ? { thinkingTokens: step.usage.thinkingTokens }
            : {}),
          usageUnavailable: step.usage.unavailable === true,
          stopReason: step.stopReason,
        });
        return step;
      } catch (error) {
        recorder.model({
          durationMs: performance.now() - started,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          usageUnavailable: false,
          stopReason: 'error',
          error: (error as { code?: string })?.code ?? 'UNKNOWN',
          ...(typeof (error as { detail?: unknown })?.detail === 'string'
            ? { errorDetail: (error as { detail: string }).detail }
            : {}),
        });
        throw error;
      }
    },
  };
}

/** The agent's real MCP connector, with every executed tool call recorded. */
export function instrumentedConnectMcp(
  options: { url: string; timeoutMs: number },
  recorder: Recorder,
): (token: string) => Promise<McpToolClient> {
  return async (token) => {
    const client = await connectMcp({ url: options.url, token, timeoutMs: options.timeoutMs });
    return {
      ...client,
      async call(name, args, signal) {
        const started = performance.now();
        const outcome = await client.call(name, args, signal);
        const data = outcome.data as { orderId?: unknown } | null;
        recorder.tool({
          name,
          args: redactArgs(args),
          ok: outcome.ok,
          ...(outcome.error ? { code: outcome.error.code } : {}),
          durationMs: performance.now() - started,
          ...(name === 'place_order' && outcome.ok && typeof data?.orderId === 'string'
            ? { orderId: data.orderId }
            : {}),
        });
        return outcome;
      },
    };
  };
}
