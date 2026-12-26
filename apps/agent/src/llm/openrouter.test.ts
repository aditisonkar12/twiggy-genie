import { describe, expect, it } from 'vitest';
import { createConfiguredProvider, type ProviderSettings } from './factory.js';
import {
  createOpenRouterProvider,
  type FreeModelVerification,
  type OpenRouterOptions,
  ProviderConfigError,
  sameModel,
  sanitizeDiagnostic,
  toChatMessages,
  verifyFreeModel,
} from './openrouter.js';
import { LlmError, type LlmRequest } from './types.js';

/*
 * The OpenRouter adapter against mocked HTTP: no key, no network, no cost.
 */

const MODEL = 'z-ai/glm-5.3:free';
const VERIFIED: FreeModelVerification = {
  model: MODEL,
  endpoints: [{ provider: 'Test', pricing: { prompt: '0', completion: '0' } }],
  checkedAt: '2026-12-26T00:00:00.000Z',
  source: 'test',
};

/** An SSE response body from chunks (OpenAI chat-completion chunk objects). */
function sse(chunks: unknown[], options: { comment?: boolean; done?: boolean } = {}): Response {
  const lines = [
    ...(options.comment === false ? [] : [': OPENROUTER PROCESSING', '']),
    ...chunks.flatMap((c) => [`data: ${JSON.stringify(c)}`, '']),
    ...(options.done === false ? [] : ['data: [DONE]', '']),
  ].join('\n');
  return new Response(lines, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

interface Call {
  url: string;
  // biome-ignore lint/suspicious/noExplicitAny: captured request body, asserted below.
  body: any;
  headers: Record<string, string>;
}

function fakeFetch(responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, calls };
}

const sleeps: number[] = [];
function provider(responses: (Response | Error)[], over: Partial<OpenRouterOptions> = {}) {
  const f = fakeFetch(responses);
  sleeps.length = 0;
  const p = createOpenRouterProvider({
    apiKey: 'test-key-not-real',
    model: MODEL,
    maxTokens: 4000,
    timeoutMs: 5000,
    maxRetries: 2,
    minRequestIntervalMs: 0,
    verification: VERIFIED,
    fetch: f.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
  });
  return { p, calls: f.calls };
}

const request = (): LlmRequest => ({
  system: 'SYSTEM',
  tools: [
    {
      name: 'get_menu',
      description: 'Menu',
      inputSchema: { type: 'object', properties: { restaurant_id: { type: 'string' } } },
    },
  ],
  messages: [
    { role: 'user', parts: [{ type: 'text', text: 'menu of R001' }] },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Looking.' },
        { type: 'tool_call', id: 'call_1', name: 'get_menu', input: { restaurant_id: 'R001' } },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          type: 'tool_result',
          toolCallId: 'call_1',
          content: 'Menu of R001: 25 dishes',
          isError: false,
        },
      ],
    },
  ],
  signal: new AbortController().signal,
});

const chunk = (
  delta: Record<string, unknown>,
  finish: string | null = null,
  extra: Record<string, unknown> = {},
) => ({
  model: 'z-ai/glm-5.3-20260816',
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

describe('OpenRouter provider', () => {
  it('sends a pinned free model with no fallback, a zero price cap, the tools and the history', async () => {
    const { p, calls } = provider([sse([chunk({ content: 'Hi' }, 'stop')])]);
    await p.step(request(), () => {});
    const { url, body, headers } = calls[0] as Call;
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(headers.authorization).toBe('Bearer test-key-not-real');
    expect(body.model).toBe(MODEL);
    expect(body).not.toHaveProperty('models');
    expect(body).not.toHaveProperty('route');
    expect(body.provider).toEqual({
      allow_fallbacks: false,
      require_parameters: true,
      max_price: { prompt: 0, completion: 0, request: 0 },
    });
    expect(body.stream).toBe(true);
    expect(body.tools[0]).toEqual({
      type: 'function',
      function: {
        name: 'get_menu',
        description: 'Menu',
        parameters: { type: 'object', properties: { restaurant_id: { type: 'string' } } },
      },
    });
    // Tool-result continuation: assistant tool call, then the tool message with the same ID.
    expect(body.messages).toEqual([
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'menu of R001' },
      {
        role: 'assistant',
        content: 'Looking.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_menu', arguments: '{"restaurant_id":"R001"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Menu of R001: 25 dishes' },
    ]);
  });

  it('streams text deltas and reports usage (cached tokens separately, provider cost)', async () => {
    const { p } = provider([
      sse([
        chunk({ content: 'Hel' }),
        chunk({ content: 'lo' }),
        chunk({}, 'stop', {
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 40,
            prompt_tokens_details: { cached_tokens: 200 },
            cost: 0,
          },
        }),
      ]),
    ]);
    const deltas: string[] = [];
    const step = await p.step(request(), (d) => deltas.push(d));
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(step.parts).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(step.stopReason).toBe('end_turn');
    expect(step.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 40,
      cacheReadInputTokens: 200,
      cacheCreationInputTokens: 0,
      costUsd: 0,
    });
  });

  it('marks usage unavailable (not zero) when the provider sends none', async () => {
    const { p } = provider([sse([chunk({ content: 'x' }, 'stop')])]);
    expect((await p.step(request(), () => {})).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      unavailable: true,
    });
  });

  it('assembles streamed tool calls (split arguments, several calls) and keeps their IDs', async () => {
    const { p } = provider([
      sse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_a',
              type: 'function',
              function: { name: 'search_restaurants', arguments: '{"cuis' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'ine":"Chinese"}' } }] }),
        chunk({
          tool_calls: [
            {
              index: 1,
              id: 'call_b',
              type: 'function',
              function: { name: 'view_cart', arguments: '' },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ]),
    ]);
    const step = await p.step(request(), () => {});
    expect(step.stopReason).toBe('tool_use');
    expect(step.parts).toEqual([
      {
        type: 'tool_call',
        id: 'call_a',
        name: 'search_restaurants',
        input: { cuisine: 'Chinese' },
      },
      { type: 'tool_call', id: 'call_b', name: 'view_cart', input: {} },
    ]);
  });

  it('never executes malformed tool arguments: the step fails instead', async () => {
    const { p } = provider([
      sse([
        chunk(
          {
            tool_calls: [
              {
                index: 0,
                id: 'c',
                function: { name: 'place_order', arguments: '{"confirmation_id": "tg' },
              },
            ],
          },
          'length',
        ),
      ]),
    ]);
    await expect(p.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_BAD_RESPONSE' });
  });

  it('retries 429 with Retry-After, then succeeds; gives up after maxRetries', async () => {
    const ok = sse([chunk({ content: 'ok' }, 'stop')]);
    const { p, calls } = provider([
      json(429, { error: { code: 429, message: 'rate limited' } }, { 'retry-after': '7' }),
      ok,
    ]);
    const step = await p.step(request(), () => {});
    expect(step.parts).toEqual([{ type: 'text', text: 'ok' }]);
    expect(calls).toHaveLength(2);
    expect(sleeps).toContain(7000);

    const limited = () => json(429, { error: { code: 429, message: 'free-models-per-day' } });
    const { p: p2, calls: c2 } = provider([limited(), limited(), limited()]);
    await expect(p2.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_RATE_LIMITED' });
    expect(c2).toHaveLength(3);
  });

  it('maps errors: 401 auth, 402 payment required (no retry, no paid fallback), 5xx, in-stream errors, timeouts', async () => {
    await expect(provider([json(401, {})]).p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_AUTH',
    });
    const pay = provider([json(402, { error: { code: 402, message: 'negative balance' } })]);
    await expect(pay.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_UNAVAILABLE',
    });
    expect(pay.calls).toHaveLength(1);
    expect(pay.calls[0]?.body.model).toBe(MODEL);
    const down = provider([json(503, {}), json(503, {}), json(503, {})]);
    await expect(down.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_UNAVAILABLE',
    });
    const midStream = provider([
      sse([{ error: { code: 400, message: 'bad tool schema' } }]),
      sse([]),
    ]);
    await expect(midStream.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_BAD_RESPONSE',
    });
    const net = provider([
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
    ]);
    await expect(net.p.step(request(), () => {})).rejects.toBeInstanceOf(LlmError);
  });

  it('keeps the sanitized upstream reason of a 429 for diagnostics (not shown to users)', async () => {
    // The exact body OpenRouter returned for an upstream-limited free model on 2026-12-26.
    const body = {
      error: {
        code: 429,
        message: 'Provider returned error',
        metadata: {
          provider_name: 'Decart',
          raw: 'z-ai/glm-5.3:free is temporarily rate-limited upstream. Please retry shortly, or add your own provider key to use your own limits: https://openrouter.ai/workspaces/default/byok',
        },
      },
    };
    const { p } = provider([json(429, body), json(429, body), json(429, body)]);
    const error = (await p.step(request(), () => {}).catch((e: unknown) => e)) as LlmError;
    expect(error).toBeInstanceOf(LlmError);
    expect(error.code).toBe('LLM_RATE_LIMITED');
    expect(error.message).toBe('The language model is busy. Please try again shortly.');
    expect(error.detail).toBe(
      'HTTP 429: Decart: z-ai/glm-5.3:free is temporarily rate-limited upstream. Please retry shortly, or add your own provider key to use your own limits: https://openrouter.ai/workspaces/default/byok',
    );
  });

  it('keeps the upstream reason of an in-stream error, and of other HTTP errors', async () => {
    const midStream = provider([
      sse([
        {
          error: {
            code: 503,
            message: 'Provider returned error',
            metadata: {
              provider_name: 'Google AI Studio',
              raw: { error: { message: 'model overloaded' } },
            },
          },
        },
      ]),
      sse([{ error: { code: 503, message: 'x' } }]),
      sse([{ error: { code: 503, message: 'x' } }]),
    ]);
    const error = (await midStream.p
      .step(request(), () => {})
      .catch((e: unknown) => e)) as LlmError;
    expect(error.code).toBe('LLM_UNAVAILABLE');
    expect(error.detail).toBe('HTTP 503: x');
    const first = provider([
      sse([
        {
          error: {
            code: 400,
            message: 'Provider returned error',
            metadata: {
              provider_name: 'Google AI Studio',
              raw: { error: { message: 'tool schema rejected' } },
            },
          },
        },
      ]),
    ]);
    const bad = (await first.p.step(request(), () => {}).catch((e: unknown) => e)) as LlmError;
    expect(bad.detail).toBe('HTTP 400: Google AI Studio: tool schema rejected');
  });

  it('sanitizes diagnostics: credentials, bearer tokens, URL query strings and control characters', () => {
    expect(
      sanitizeDiagnostic(
        'bad key sk-or-v1-abcdef0123456789 sent as Bearer sk-or-v1-zzz9999999 to https://x.example/a?key=secret&u=1\n\u0007end',
      ),
    ).toBe('bad key [redacted] sent as Bearer [redacted] to https://x.example/a end');
    expect(sanitizeDiagnostic('a'.repeat(1000))).toHaveLength(300);
  });

  it('rejects a response served by another model, or one that reports a cost', async () => {
    const other = provider(
      [sse([{ ...chunk({ content: 'x' }, 'stop'), model: 'openai/gpt-paid' }])],
      { maxRetries: 0 },
    );
    await expect(other.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_BAD_RESPONSE',
    });
    const charged = provider([
      sse([
        chunk({ content: 'x' }, 'stop', {
          usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0004 },
        }),
      ]),
    ]);
    await expect(charged.p.step(request(), () => {})).rejects.toThrow(/non-zero cost/);
    expect(sameModel(MODEL, 'z-ai/glm-5.3-20260816')).toBe(true);
    expect(sameModel(MODEL, 'z-ai/glm-5.3:free')).toBe(true);
    expect(sameModel(MODEL, 'z-ai/glm-5.4')).toBe(false);
  });

  it('fails a stream that ends without a finish reason; honours cancellation', async () => {
    await expect(
      provider([sse([chunk({ content: 'x' })], { done: false })], { maxRetries: 0 }).p.step(
        request(),
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'LLM_BAD_RESPONSE' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider([]).p.step({ ...request(), signal: controller.signal }, () => {}),
    ).rejects.toMatchObject({ code: 'LLM_ABORTED' });
  });

  it('spaces requests at least minRequestIntervalMs apart (free-tier rate limit)', async () => {
    let clock = 1_000;
    const { p } = provider([sse([chunk({}, 'stop')]), sse([chunk({}, 'stop')])], {
      minRequestIntervalMs: 3_100,
      now: () => clock,
    });
    await p.step(request(), () => {});
    clock += 1_000;
    await p.step(request(), () => {});
    expect(sleeps).toEqual([2_100]);
  });
});

describe('OpenRouter configuration and free-pricing verification', () => {
  const endpoints = (pricing: Record<string, string>[]) =>
    json(200, {
      data: {
        id: MODEL,
        endpoints: pricing.map((p, i) => ({
          provider_name: `P${i}`,
          pricing: { ...p, discount: 0 },
        })),
      },
    });

  it('verifies every endpoint is priced 0 and records the evidence', async () => {
    const { fetch, calls } = fakeFetch([
      endpoints([{ prompt: '0', completion: '0', request: '0' }]),
    ]);
    const v = await verifyFreeModel({
      model: MODEL,
      fetch,
      now: () => new Date('2026-12-26T10:00:00Z'),
    });
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/models/z-ai/glm-5.3:free/endpoints');
    expect(v).toMatchObject({
      model: MODEL,
      checkedAt: '2026-12-26T10:00:00.000Z',
      endpoints: [{ provider: 'P0', pricing: { prompt: '0', completion: '0', request: '0' } }],
    });
  });

  it.each([
    [
      'a paid endpoint',
      [
        { prompt: '0', completion: '0' },
        { prompt: '0.0000004', completion: '0.0000016' },
      ],
    ],
    ['a paid request fee', [{ prompt: '0', completion: '0', request: '0.001' }]],
    ['no endpoints', []],
    ['no prices listed', [{}]],
  ])('rejects the model when there is %s', async (_label, pricing) => {
    const { fetch } = fakeFetch([endpoints(pricing as Record<string, string>[])]);
    await expect(verifyFreeModel({ model: MODEL, fetch })).rejects.toBeInstanceOf(
      ProviderConfigError,
    );
  });

  it('rejects when pricing cannot be read (HTTP error or network failure)', async () => {
    await expect(
      verifyFreeModel({ model: MODEL, fetch: fakeFetch([json(404, {})]).fetch }),
    ).rejects.toThrow(/Could not verify/);
    await expect(
      verifyFreeModel({ model: MODEL, fetch: fakeFetch([new TypeError('fetch failed')]).fetch }),
    ).rejects.toThrow(/Could not verify/);
  });

  it('rejects paid, unpinned or router model IDs before any request', async () => {
    for (const model of [
      'z-ai/glm-5.3',
      '~z-ai/glm-latest:free',
      'openrouter/free',
      'openrouter/auto',
    ]) {
      const { fetch, calls } = fakeFetch([]);
      await expect(verifyFreeModel({ model, fetch })).rejects.toBeInstanceOf(ProviderConfigError);
      expect(calls).toHaveLength(0);
      expect(() =>
        createOpenRouterProvider({
          apiKey: 'k',
          model,
          maxTokens: 1,
          timeoutMs: 1,
          maxRetries: 0,
          minRequestIntervalMs: 0,
          verification: { ...VERIFIED, model },
        }),
      ).toThrow(ProviderConfigError);
    }
  });

  it('refuses to start without a key or with a verification for another model', () => {
    const base = {
      model: MODEL,
      maxTokens: 1,
      timeoutMs: 1,
      maxRetries: 0,
      minRequestIntervalMs: 0,
      verification: VERIFIED,
    };
    expect(() => createOpenRouterProvider({ ...base, apiKey: '' })).toThrow(/OPENROUTER_API_KEY/);
    expect(() =>
      createOpenRouterProvider({ ...base, apiKey: 'k', model: 'google/gemma-4-31b-it:free' }),
    ).toThrow(/different model/);
  });

  it('maps tool results that arrive with user text: tool messages first', () => {
    expect(
      toChatMessages('S', [
        {
          role: 'user',
          parts: [
            { type: 'tool_result', toolCallId: 'a', content: 'ERROR X', isError: true },
            { type: 'text', text: 'hi' },
          ],
        },
      ]),
    ).toEqual([
      { role: 'system', content: 'S' },
      { role: 'tool', tool_call_id: 'a', content: 'ERROR X' },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('provider selection', () => {
  const settings: ProviderSettings = {
    LLM_PROVIDER: 'anthropic',
    LLM_MODEL: 'claude-opus-5-5',
    ANTHROPIC_API_KEY: 'test-key-not-real',
    OPENROUTER_API_KEY: undefined,
    OPENROUTER_MODEL: MODEL,
    OPENROUTER_MIN_REQUEST_INTERVAL_MS: 0,
    GOOGLE_API_KEY: undefined,
    GOOGLE_MODEL: 'gemini-3.5-flash-lite',
    GOOGLE_BILLING_TIER: undefined,
    GOOGLE_MIN_REQUEST_INTERVAL_MS: 0,
    LLM_MAX_TOKENS: 16000,
    LLM_EFFORT: 'medium',
    LLM_TIMEOUT_MS: 120000,
    LLM_MAX_RETRIES: 2,
    LLM_REFUSAL_FALLBACK: true,
  };

  it('anthropic: the Anthropic provider, no pricing verification, no network', async () => {
    const { fetch, calls } = fakeFetch([]);
    const configured = await createConfiguredProvider(settings, { fetch });
    expect(configured.provider).toMatchObject({ name: 'anthropic', model: 'claude-opus-5-5' });
    expect(configured.verification).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('openrouter: verifies the free model first, then builds the OpenRouter provider', async () => {
    const { fetch, calls } = fakeFetch([
      json(200, {
        data: { endpoints: [{ provider_name: 'P', pricing: { prompt: '0', completion: '0' } }] },
      }),
    ]);
    const configured = await createConfiguredProvider(
      { ...settings, LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k' },
      { fetch },
    );
    expect(configured.provider).toMatchObject({ name: 'openrouter', model: MODEL });
    expect(configured.verification?.endpoints).toHaveLength(1);
    expect(calls[0]?.url).toContain('/models/z-ai/glm-5.3:free/endpoints');
  });

  it('openrouter with a priced model fails to start: no fallback to Anthropic or the mock', async () => {
    const { fetch } = fakeFetch([
      json(200, {
        data: {
          endpoints: [{ provider_name: 'P', pricing: { prompt: '0.000001', completion: '0' } }],
        },
      }),
    ]);
    await expect(
      createConfiguredProvider(
        { ...settings, LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k' },
        { fetch },
      ),
    ).rejects.toBeInstanceOf(ProviderConfigError);
  });
});
