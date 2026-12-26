import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { createAnthropicProvider } from './anthropic.js';
import { LlmError, type LlmRequest } from './types.js';

/*
 * The Anthropic adapter, tested against a fake SDK client: no API key, no
 * network, no cost. Verifies the request shape and the error mapping.
 */

interface Captured {
  // biome-ignore lint/suspicious/noExplicitAny: captured request body, asserted below.
  body: any;
  // biome-ignore lint/suspicious/noExplicitAny: captured request options.
  options: any;
}

function fakeClient(
  result: { content: unknown[]; stop_reason: string } | Error,
  texts: string[] = [],
  usage: Record<string, number> = { input_tokens: 10, output_tokens: 5 },
) {
  const captured: Captured[] = [];
  const client = {
    beta: {
      messages: {
        stream(body: unknown, options: unknown) {
          captured.push({ body, options });
          const handlers: ((t: string) => void)[] = [];
          return {
            on(event: string, handler: (t: string) => void) {
              if (event === 'text') handlers.push(handler);
              return this;
            },
            async finalMessage() {
              if (result instanceof Error) throw result;
              for (const t of texts) for (const h of handlers) h(t);
              return { ...result, usage };
            },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, captured };
}

const request = (): LlmRequest => ({
  system: 'SYSTEM',
  tools: [
    {
      name: 'view_cart',
      description: 'View the cart',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  messages: [
    { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    {
      role: 'assistant',
      parts: [{ type: 'tool_call', id: 'tu_1', name: 'view_cart', input: {} }],
      providerReplay: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'tool_use', id: 'tu_1', name: 'view_cart', input: {} },
      ],
    },
    {
      role: 'user',
      parts: [{ type: 'tool_result', toolCallId: 'tu_1', content: 'empty', isError: false }],
    },
  ],
  signal: new AbortController().signal,
});

const options = {
  apiKey: 'unused-in-tests',
  model: 'claude-opus-5-5',
  maxTokens: 16000,
  effort: 'medium' as const,
  timeoutMs: 1000,
  maxRetries: 0,
  refusalFallback: true,
};

describe('anthropic provider', () => {
  it('sends adaptive thinking, effort, eager tool streaming and the refusal fallback, and no sampling parameters', async () => {
    const { client, captured } = fakeClient(
      { content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn' },
      ['Hel', 'lo'],
    );
    const provider = createAnthropicProvider({ ...options, client });
    const deltas: string[] = [];
    const step = await provider.step(request(), (d) => deltas.push(d));
    const body = captured[0]?.body;
    expect(body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: 'SYSTEM',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body.tools[0]).toEqual({
      name: 'view_cart',
      description: 'View the cart',
      input_schema: { type: 'object', properties: {} },
      eager_input_streaming: true,
    });
    // Thinking from earlier in the same turn is replayed verbatim; tool results map to tool_result blocks.
    expect(body.messages[1].content[0]).toEqual({
      type: 'thinking',
      thinking: '',
      signature: 'sig',
    });
    expect(body.messages[2].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'tu_1',
      content: 'empty',
      is_error: false,
    });
    expect(captured[0]?.options.signal).toBeInstanceOf(AbortSignal);
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(step).toMatchObject({
      parts: [{ type: 'text', text: 'Hello' }],
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  });

  it('reports cached prompt tokens separately (needed for exact cost accounting)', async () => {
    const { client } = fakeClient(
      { content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn' },
      [],
      {
        input_tokens: 120,
        output_tokens: 40,
        cache_read_input_tokens: 3000,
        cache_creation_input_tokens: 500,
      },
    );
    const step = await createAnthropicProvider({ ...options, client }).step(request(), () => {});
    expect(step.usage).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cacheReadInputTokens: 3000,
      cacheCreationInputTokens: 500,
    });
  });

  it('omits the fallback beta when disabled and maps tool_use blocks', async () => {
    const { client, captured } = fakeClient({
      content: [
        { type: 'thinking', thinking: '', signature: 's' },
        { type: 'tool_use', id: 'tu_9', name: 'get_menu', input: { restaurant_id: 'R001' } },
      ],
      stop_reason: 'tool_use',
    });
    const step = await createAnthropicProvider({ ...options, refusalFallback: false, client }).step(
      request(),
      () => {},
    );
    expect(captured[0]?.body).not.toHaveProperty('betas');
    expect(captured[0]?.body).not.toHaveProperty('fallbacks');
    expect(step.parts).toEqual([
      { type: 'tool_call', id: 'tu_9', name: 'get_menu', input: { restaurant_id: 'R001' } },
    ]);
    expect(step.stopReason).toBe('tool_use');
    // Thinking is kept only as opaque replay data, never as visible parts.
    expect(step.providerReplay).toHaveLength(2);
  });

  it.each([
    [new Anthropic.AuthenticationError(401, {}, 'bad key', new Headers()), 'LLM_AUTH'],
    [new Anthropic.RateLimitError(429, {}, 'slow down', new Headers()), 'LLM_RATE_LIMITED'],
    [new Anthropic.InternalServerError(529, {}, 'overloaded', new Headers()), 'LLM_UNAVAILABLE'],
    [new Anthropic.APIConnectionTimeoutError(), 'LLM_TIMEOUT'],
    [new Anthropic.APIConnectionError({ message: 'reset' }), 'LLM_UNAVAILABLE'],
    [new Anthropic.APIUserAbortError(), 'LLM_ABORTED'],
    [new Anthropic.BadRequestError(400, {}, 'bad', new Headers()), 'LLM_BAD_RESPONSE'],
    [new SyntaxError('Unexpected token in JSON'), 'LLM_BAD_RESPONSE'],
  ])('maps %s to %s without leaking details', async (error, code) => {
    const { client } = fakeClient(error as Error);
    const failure = await createAnthropicProvider({ ...options, client })
      .step(request(), () => {})
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LlmError);
    expect((failure as LlmError).code).toBe(code);
    expect((failure as LlmError).message).not.toContain('unused-in-tests');
  });
});
