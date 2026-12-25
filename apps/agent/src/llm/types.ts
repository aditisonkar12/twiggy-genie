/*
 * Provider-independent LLM interface. Nothing outside src/llm/ sees a
 * provider SDK type; adding another provider means implementing LlmProvider.
 */

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the tool input, exactly as advertised by the MCP server. */
  inputSchema: Record<string, unknown>;
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolCallId: string; content: string; isError: boolean };

export interface LlmMessage {
  role: 'user' | 'assistant';
  parts: ContentPart[];
  /**
   * Opaque provider content for an assistant step produced EARLIER IN THE
   * SAME TURN (e.g. Anthropic thinking blocks). Replayed verbatim inside the
   * turn's tool loop and never persisted; persisted history uses `parts` only.
   */
  providerReplay?: unknown;
}

export interface LlmRequest {
  /** Static instructions: byte-identical across turns. */
  system: string;
  /** Tool list: byte-identical across turns. */
  tools: ToolSpec[];
  messages: LlmMessage[];
  signal: AbortSignal;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface LlmStep {
  /** Visible text and tool calls of this step, in order. */
  parts: ContentPart[];
  stopReason: StopReason;
  providerReplay: unknown;
  usage: { inputTokens: number; outputTokens: number };
}

export type LlmErrorCode =
  | 'LLM_AUTH'
  | 'LLM_RATE_LIMITED'
  | 'LLM_TIMEOUT'
  | 'LLM_UNAVAILABLE'
  | 'LLM_BAD_RESPONSE'
  | 'LLM_ABORTED';

export class LlmError extends Error {
  override readonly name = 'LlmError';
  constructor(
    readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  /**
   * Runs one model step, streaming visible text through `onText`. Retries of
   * the model call itself are safe (no side effects) and handled inside the
   * provider; tool execution is NEVER retried here.
   */
  step(request: LlmRequest, onText: (delta: string) => void): Promise<LlmStep>;
}
