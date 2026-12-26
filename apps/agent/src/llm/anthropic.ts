import Anthropic from '@anthropic-ai/sdk';
import {
  type ContentPart,
  LlmError,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  type StopReason,
} from './types.js';

/*
 * Anthropic provider (official @anthropic-ai/sdk, beta Messages API).
 *
 * - Model and limits come from configuration (LLM_MODEL, LLM_MAX_TOKENS,
 *   LLM_EFFORT, LLM_TIMEOUT_MS, LLM_MAX_RETRIES). Current Claude models reject
 *   sampling parameters (temperature/top_p/top_k) with a 400, so none are sent;
 *   `output_config.effort` is the quality/latency control.
 * - Thinking is adaptive (always on for claude-opus-5-5). Thinking blocks are
 *   replayed unchanged only inside the turn's tool loop (`providerReplay`), and
 *   never persisted: earlier turns are sent as visible text + tool calls only,
 *   so the system prompt, tool list and history stay append-only.
 * - Refusals: the server-side fallback (`fallbacks: "default"`, beta
 *   server-side-fallback-2026-07-01) re-runs a declined request on a fallback
 *   model; disable with LLM_REFUSAL_FALLBACK=false. A final refusal stops the turn.
 * - The SDK retries 408/409/429/5xx/connection errors itself (bounded by
 *   maxRetries). Tool calls are executed by the orchestrator, never here.
 */

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  maxTokens: number;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  timeoutMs: number;
  maxRetries: number;
  refusalFallback: boolean;
  /** For tests only: inject a preconfigured client. */
  client?: Anthropic;
}

type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;

function toApiMessages(messages: LlmMessage[]): BetaMessageParam[] {
  return messages.map((m): BetaMessageParam => {
    if (m.role === 'assistant' && m.providerReplay) {
      return { role: 'assistant', content: m.providerReplay as BetaContentBlockParam[] };
    }
    const content: BetaContentBlockParam[] = m.parts.map((p): BetaContentBlockParam => {
      if (p.type === 'text') return { type: 'text', text: p.text };
      if (p.type === 'tool_call')
        return { type: 'tool_use', id: p.id, name: p.name, input: p.input };
      return {
        type: 'tool_result',
        tool_use_id: p.toolCallId,
        content: p.content,
        is_error: p.isError,
      };
    });
    return { role: m.role, content };
  });
}

function mapStopReason(reason: string | null | undefined): StopReason {
  if (
    reason === 'end_turn' ||
    reason === 'tool_use' ||
    reason === 'max_tokens' ||
    reason === 'refusal'
  )
    return reason;
  return 'other';
}

function mapError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  if (error instanceof Anthropic.APIUserAbortError)
    return new LlmError('LLM_ABORTED', 'The request was cancelled.');
  if (
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError
  ) {
    return new LlmError('LLM_AUTH', 'The language model rejected the configured credentials.');
  }
  if (error instanceof Anthropic.RateLimitError)
    return new LlmError(
      'LLM_RATE_LIMITED',
      'The language model is busy. Please try again shortly.',
    );
  if (error instanceof Anthropic.APIConnectionTimeoutError)
    return new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.');
  if (
    error instanceof Anthropic.APIConnectionError ||
    error instanceof Anthropic.InternalServerError
  ) {
    return new LlmError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.');
  }
  if (error instanceof Anthropic.APIError)
    return new LlmError(
      'LLM_BAD_RESPONSE',
      `The language model returned an error (status ${String(error.status)}).`,
    );
  return new LlmError('LLM_BAD_RESPONSE', 'The language model response could not be processed.');
}

export function createAnthropicProvider(options: AnthropicOptions): LlmProvider {
  const client =
    options.client ??
    new Anthropic({
      apiKey: options.apiKey,
      timeout: options.timeoutMs,
      maxRetries: options.maxRetries,
    });

  return {
    name: 'anthropic',
    model: options.model,
    async step(request: LlmRequest, onText: (delta: string) => void): Promise<LlmStep> {
      try {
        const stream = client.beta.messages.stream(
          {
            model: options.model,
            max_tokens: options.maxTokens,
            system: request.system,
            thinking: { type: 'adaptive' },
            output_config: { effort: options.effort },
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
              // Inputs are validated against the MCP schema before execution.
              eager_input_streaming: true,
            })),
            messages: toApiMessages(request.messages),
            ...(options.refusalFallback
              ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
              : {}),
          },
          { signal: request.signal },
        );
        stream.on('text', (delta) => onText(delta));
        const message = await stream.finalMessage();

        const parts: ContentPart[] = [];
        for (const block of message.content) {
          if (block.type === 'text' && block.text) parts.push({ type: 'text', text: block.text });
          if (block.type === 'tool_use') {
            const input =
              block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                ? (block.input as Record<string, unknown>)
                : {};
            parts.push({ type: 'tool_call', id: block.id, name: block.name, input });
          }
        }
        return {
          parts,
          stopReason: mapStopReason(message.stop_reason),
          providerReplay: message.content,
          usage: {
            inputTokens: message.usage.input_tokens,
            outputTokens: message.usage.output_tokens,
            cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
            cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
          },
        };
      } catch (error) {
        throw mapError(error);
      }
    },
  };
}
