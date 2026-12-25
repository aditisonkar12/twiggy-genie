import {
  type ContentPart,
  LlmError,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
} from './types.js';

/*
 * Deterministic, offline provider for tests and local development without an
 * API key. Each step is produced by a script function that sees the request
 * (system, tools, messages), so tests can build tool calls from earlier tool
 * results (e.g. pass back the confirmation_id that preview_order returned).
 * It never calls the network and costs nothing.
 */

export interface ScriptContext {
  request: LlmRequest;
  /** Text of the most recent user message (without the agent's state block). */
  lastUserText: string;
  /** Tool results seen so far in the current turn, newest last. */
  turnToolResults: { name: string; isError: boolean; content: string }[];
  /** Structured data from the last successful result of a tool in this turn, if any. */
  lastData: (toolName: string) => unknown;
}

export type ScriptStep =
  | { text?: string; toolCalls?: { name: string; input: Record<string, unknown> }[] }
  | { error: LlmError }
  | { delayMs: number; next: ScriptStep };

export type Script = (ctx: ScriptContext) => ScriptStep;

let callCounter = 0;

function lastUserText(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = m.parts.find(
      (p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text',
    );
    if (text) return text.text.split('\n<genie_state>')[0] ?? '';
  }
  return '';
}

function turnResults(messages: LlmMessage[]) {
  const out: { name: string; isError: boolean; content: string }[] = [];
  const names = new Map<string, string>();
  // Walk back to the last user message that carries text (the turn start).
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user' && m.parts.some((p) => p.type === 'text')) {
      start = i;
      break;
    }
  }
  for (const m of messages.slice(start)) {
    for (const p of m.parts) {
      if (p.type === 'tool_call') names.set(p.id, p.name);
      if (p.type === 'tool_result')
        out.push({ name: names.get(p.toolCallId) ?? '?', isError: p.isError, content: p.content });
    }
  }
  return out;
}

/** Extracts the JSON payload from a tool result's <untrusted-data> block. */
export function payloadOf(content: string): unknown {
  const start = content.indexOf('\n<untrusted-data');
  const open = content.indexOf('>\n', start);
  const end = content.lastIndexOf('\n</untrusted-data>');
  if (start < 0 || open < 0 || end < 0) return null;
  try {
    return JSON.parse(content.slice(open + 2, end));
  } catch {
    return null;
  }
}

export interface MockProvider extends LlmProvider {
  /** Every request the provider received (for assertions). */
  readonly requests: LlmRequest[];
  /** Replace the script (e.g. per test). */
  setScript(script: Script): void;
}

export function createMockProvider(initial: Script): MockProvider {
  let script = initial;
  const requests: LlmRequest[] = [];
  return {
    name: 'mock',
    model: 'mock-genie',
    requests,
    setScript(next) {
      script = next;
    },
    async step(request: LlmRequest, onText: (delta: string) => void): Promise<LlmStep> {
      requests.push(request);
      const results = turnResults(request.messages);
      let step = script({
        request,
        lastUserText: lastUserText(request.messages),
        turnToolResults: results,
        lastData: (tool) => {
          const hit = [...results].reverse().find((r) => r.name === tool && !r.isError);
          return hit ? payloadOf(hit.content) : null;
        },
      });
      while ('delayMs' in step) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, (step as { delayMs: number }).delayMs);
          request.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new LlmError('LLM_ABORTED', 'The request was cancelled.'));
          });
        });
        step = step.next;
      }
      if ('error' in step) throw step.error;
      if (request.signal.aborted) throw new LlmError('LLM_ABORTED', 'The request was cancelled.');
      const parts: ContentPart[] = [];
      if (step.text) {
        // Stream in small chunks, like a real provider.
        for (const chunk of step.text.match(/.{1,12}/gs) ?? []) onText(chunk);
        parts.push({ type: 'text', text: step.text });
      }
      for (const call of step.toolCalls ?? []) {
        callCounter += 1;
        parts.push({
          type: 'tool_call',
          id: `toolu_mock_${callCounter}`,
          name: call.name,
          input: call.input,
        });
      }
      return {
        parts,
        stopReason: step.toolCalls?.length ? 'tool_use' : 'end_turn',
        providerReplay: undefined,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}
