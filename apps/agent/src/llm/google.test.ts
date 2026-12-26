import {
  ApiError,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';
import { describe, expect, it } from 'vitest';
import { createConfiguredProvider, type ProviderSettings } from './factory.js';
import {
  createGoogleProvider,
  GoogleConfigError,
  type GoogleGenerateClient,
  type GoogleOptions,
  sameGeminiModel,
  toGeminiContents,
} from './google.js';
import { LlmError, type LlmMessage, type LlmRequest } from './types.js';

/*
 * The Google Gemini adapter against a mocked SDK client: no key, no network,
 * no quota used.
 */

const MODEL = 'gemini-3.5-flash-lite';

/** A mocked stream chunk (plain JSON, as the API sends it). */
type Chunk = Record<string, unknown>;
const chunk = (parts: Record<string, unknown>[], extra: Record<string, unknown> = {}): Chunk => ({
  modelVersion: MODEL,
  candidates: [
    {
      content: { role: 'model', parts },
      ...(extra.finishReason ? { finishReason: extra.finishReason } : {}),
    },
  ],
  ...(extra.usageMetadata ? { usageMetadata: extra.usageMetadata } : {}),
});

function fakeClient(responses: (Chunk[] | Error)[]) {
  const calls: GenerateContentParameters[] = [];
  const client: GoogleGenerateClient = {
    models: {
      async generateContentStream(params) {
        calls.push(params);
        const next = responses.shift();
        if (!next) throw new Error('unexpected request');
        if (next instanceof Error) throw next;
        return (async function* () {
          for (const c of next) yield c as unknown as GenerateContentResponse;
        })();
      },
    },
  };
  return { client, calls };
}

const sleeps: number[] = [];
function provider(responses: (Chunk[] | Error)[], over: Partial<GoogleOptions> = {}) {
  const { client, calls } = fakeClient(responses);
  sleeps.length = 0;
  const p = createGoogleProvider({
    apiKey: 'test-key-not-real',
    model: MODEL,
    billingTier: 'free',
    maxTokens: 4000,
    timeoutMs: 5000,
    maxRetries: 2,
    minRequestIntervalMs: 0,
    client,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
  });
  return { p, calls };
}

const tools = [
  {
    name: 'get_menu',
    description: 'Menu',
    inputSchema: {
      type: 'object',
      properties: { restaurant_id: { type: 'string' } },
      required: ['restaurant_id'],
      additionalProperties: false,
    },
  },
];
const request = (
  messages: LlmMessage[] = [{ role: 'user', parts: [{ type: 'text', text: 'menu of R001' }] }],
): LlmRequest => ({
  system: 'SYSTEM',
  tools,
  messages,
  signal: new AbortController().signal,
});
const apiError = (status: number, message: string) => new ApiError({ status, message });

describe('Google Gemini provider', () => {
  it('sends the pinned model, system instruction, JSON-schema tools and no automatic function calling', async () => {
    const { p, calls } = provider([[chunk([{ text: 'Hi' }], { finishReason: 'STOP' })]]);
    await p.step(request(), () => {});
    const params = calls[0] as GenerateContentParameters;
    expect(params.model).toBe(MODEL);
    expect(params.config).toMatchObject({
      systemInstruction: 'SYSTEM',
      maxOutputTokens: 4000,
      automaticFunctionCalling: { disable: true },
      tools: [
        {
          functionDeclarations: [
            { name: 'get_menu', description: 'Menu', parametersJsonSchema: tools[0]?.inputSchema },
          ],
        },
      ],
    });
    expect(params.config?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(params.contents).toEqual([{ role: 'user', parts: [{ text: 'menu of R001' }] }]);
  });

  it('streams text and reports usage including thinking tokens (counted as output) and cached tokens', async () => {
    const { p } = provider([
      [
        chunk([{ text: 'Hel' }]),
        chunk([{ text: 'lo', thoughtSignature: 'sig-final' }], {
          finishReason: 'STOP',
          usageMetadata: {
            promptTokenCount: 1500,
            cachedContentTokenCount: 500,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 120,
          },
        }),
      ],
    ]);
    const deltas: string[] = [];
    const step = await p.step(request(), (d) => deltas.push(d));
    expect(deltas).toEqual(['Hel', 'lo']);
    expect(step.parts).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(step.stopReason).toBe('end_turn');
    expect(step.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 150,
      cacheReadInputTokens: 500,
      cacheCreationInputTokens: 0,
      thinkingTokens: 120,
    });
    // Streamed text is merged into one replay part that keeps the signature.
    expect(step.providerReplay).toEqual([{ text: 'Hello', thoughtSignature: 'sig-final' }]);
  });

  it('marks usage unavailable (not zero) when no usage metadata arrives', async () => {
    const { p } = provider([[chunk([{ text: 'x' }], { finishReason: 'STOP' })]]);
    expect((await p.step(request(), () => {})).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      unavailable: true,
    });
  });

  it('parses function calls with IDs and keeps thought signatures for replay; parallel calls', async () => {
    const { p } = provider([
      [
        chunk(
          [
            {
              functionCall: {
                id: 'fc_1',
                name: 'search_restaurants',
                args: { cuisine: 'Chinese' },
              },
              thoughtSignature: 'sig-1',
            },
            { functionCall: { id: 'fc_2', name: 'view_cart', args: {} } },
          ],
          { finishReason: 'STOP' },
        ),
      ],
    ]);
    const step = await p.step(request(), () => {});
    expect(step.stopReason).toBe('tool_use');
    expect(step.parts).toEqual([
      { type: 'tool_call', id: 'fc_1', name: 'search_restaurants', input: { cuisine: 'Chinese' } },
      { type: 'tool_call', id: 'fc_2', name: 'view_cart', input: {} },
    ]);
    expect(step.providerReplay).toEqual([
      {
        functionCall: { id: 'fc_1', name: 'search_restaurants', args: { cuisine: 'Chinese' } },
        thoughtSignature: 'sig-1',
      },
      { functionCall: { id: 'fc_2', name: 'view_cart', args: {} } },
    ]);
  });

  it('assigns an ID when the model omits one, identically in the call and its replay', async () => {
    const { p } = provider([
      [
        chunk([{ functionCall: { name: 'view_cart', args: {} }, thoughtSignature: 's' }], {
          finishReason: 'STOP',
        }),
      ],
    ]);
    const step = await p.step(request(), () => {});
    const call = step.parts[0] as { id: string };
    expect(call.id).toMatch(/^call_[0-9a-f]{32}$/);
    expect((step.providerReplay as { functionCall: { id: string } }[])[0]?.functionCall.id).toBe(
      call.id,
    );
  });

  it('tool-result continuation: replays the model step verbatim (signatures) and answers with functionResponse parts', () => {
    const contents = toGeminiContents([
      { role: 'user', parts: [{ type: 'text', text: 'menu of R001' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'tool_call', id: 'fc_1', name: 'get_menu', input: { restaurant_id: 'R001' } },
        ],
        providerReplay: [
          {
            functionCall: { id: 'fc_1', name: 'get_menu', args: { restaurant_id: 'R001' } },
            thoughtSignature: 'sig-1',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            type: 'tool_result',
            toolCallId: 'fc_1',
            content: 'Menu of R001: 25 dishes',
            isError: false,
          },
        ],
      },
    ]);
    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'menu of R001' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'fc_1', name: 'get_menu', args: { restaurant_id: 'R001' } },
            thoughtSignature: 'sig-1',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'fc_1',
              name: 'get_menu',
              response: { output: 'Menu of R001: 25 dishes' },
            },
          },
        ],
      },
    ]);
  });

  it('multi-turn history: earlier turns are rebuilt from stored parts; errors are sent as error responses', () => {
    const contents = toGeminiContents([
      { role: 'user', parts: [{ type: 'text', text: 'add D0001' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Adding.' },
          { type: 'tool_call', id: 'a', name: 'add_to_cart', input: { dish_id: 'D0001' } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            type: 'tool_result',
            toolCallId: 'a',
            content: 'ERROR ALLERGEN_CONFLICT',
            isError: true,
          },
        ],
      },
      { role: 'assistant', parts: [{ type: 'text', text: 'That contains peanut.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'ok, something else' }] },
    ]);
    expect(contents).toEqual([
      { role: 'user', parts: [{ text: 'add D0001' }] },
      {
        role: 'model',
        parts: [
          { text: 'Adding.' },
          { functionCall: { id: 'a', name: 'add_to_cart', args: { dish_id: 'D0001' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'a',
              name: 'add_to_cart',
              response: { error: 'ERROR ALLERGEN_CONFLICT' },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'That contains peanut.' }] },
      { role: 'user', parts: [{ text: 'ok, something else' }] },
    ]);
  });

  it('never executes a malformed or unexpected function call', async () => {
    for (const finishReason of [
      'MALFORMED_FUNCTION_CALL',
      'UNEXPECTED_TOOL_CALL',
      'TOO_MANY_TOOL_CALLS',
    ]) {
      const { p } = provider([[chunk([{ text: '' }], { finishReason })]], { maxRetries: 0 });
      await expect(p.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_BAD_RESPONSE' });
    }
    const { p } = provider([
      [
        chunk([{ functionCall: { id: 'x', name: 'get_menu', args: [1, 2] } }], {
          finishReason: 'STOP',
        }),
      ],
    ]);
    await expect(p.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_BAD_RESPONSE' });
  });

  it('maps safety stops and blocked prompts to a refusal, and MAX_TOKENS to max_tokens', async () => {
    expect(
      (
        await provider([[chunk([{ text: '' }], { finishReason: 'SAFETY' })]]).p.step(
          request(),
          () => {},
        )
      ).stopReason,
    ).toBe('refusal');
    const blocked = provider([
      [{ modelVersion: MODEL, promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } as Chunk],
    ]);
    expect((await blocked.p.step(request(), () => {})).stopReason).toBe('refusal');
    expect(
      (
        await provider([[chunk([{ text: 'cut' }], { finishReason: 'MAX_TOKENS' })]]).p.step(
          request(),
          () => {},
        )
      ).stopReason,
    ).toBe('max_tokens');
  });

  it('quota errors (429): one attempt only, sanitized detail kept, no other model tried', async () => {
    const quota = apiError(
      429,
      'got status: 429 Too Many Requests. {"error":{"code":429,"message":"You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 500","status":"RESOURCE_EXHAUSTED"}}',
    );
    const { p, calls } = provider([quota, [chunk([{ text: 'never' }], { finishReason: 'STOP' })]]);
    const error = (await p.step(request(), () => {}).catch((e: unknown) => e)) as LlmError;
    expect(error).toBeInstanceOf(LlmError);
    expect(error.code).toBe('LLM_RATE_LIMITED');
    expect(error.detail).toContain('RESOURCE_EXHAUSTED');
    expect(error.detail).toContain('generate_content_free_tier_requests');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(MODEL);
  });

  it('retries 5xx and network errors (bounded), never auth or bad-request errors', async () => {
    const ok = [chunk([{ text: 'ok' }], { finishReason: 'STOP' })];
    const { p, calls } = provider([apiError(503, 'overloaded'), ok]);
    expect((await p.step(request(), () => {})).parts).toEqual([{ type: 'text', text: 'ok' }]);
    expect(calls).toHaveLength(2);
    const down = provider([
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
    ]);
    await expect(down.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_UNAVAILABLE',
    });
    expect(down.calls).toHaveLength(3);
    const auth = provider([apiError(403, 'API key not valid. Please pass a valid API key.')]);
    await expect(auth.p.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_AUTH' });
    expect(auth.calls).toHaveLength(1);
    // The exact shape Google returned for an invalid key on 2026-12-26: HTTP 400, not 401/403.
    const badKey = provider([
      apiError(
        400,
        '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
      ),
    ]);
    await expect(badKey.p.step(request(), () => {})).rejects.toMatchObject({ code: 'LLM_AUTH' });
    expect(badKey.calls).toHaveLength(1);
    const bad = provider([apiError(400, 'Invalid JSON payload received.')]);
    await expect(bad.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_BAD_RESPONSE',
    });
    expect(bad.calls).toHaveLength(1);
  });

  it('rejects a response from a different model; accepts versions of the configured one', async () => {
    const other = provider([
      [{ ...chunk([{ text: 'x' }], { finishReason: 'STOP' }), modelVersion: 'gemini-3.6-flash' }],
    ]);
    await expect(other.p.step(request(), () => {})).rejects.toMatchObject({
      code: 'LLM_BAD_RESPONSE',
    });
    expect(sameGeminiModel(MODEL, 'gemini-3.5-flash-lite-001')).toBe(true);
    expect(sameGeminiModel(MODEL, 'models/gemini-3.5-flash-lite')).toBe(true);
    expect(sameGeminiModel(MODEL, 'gemini-3.5-flash')).toBe(false);
  });

  it('fails a stream without a finish reason; honours cancellation; throttles requests', async () => {
    await expect(
      provider([[chunk([{ text: 'x' }])]], { maxRetries: 0 }).p.step(request(), () => {}),
    ).rejects.toMatchObject({ code: 'LLM_BAD_RESPONSE' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider([]).p.step({ ...request(), signal: controller.signal }, () => {}),
    ).rejects.toMatchObject({ code: 'LLM_ABORTED' });
    let clock = 0;
    const throttled = provider(
      [[chunk([], { finishReason: 'STOP' })], [chunk([], { finishReason: 'STOP' })]],
      {
        minRequestIntervalMs: 4_100,
        now: () => clock,
      },
    );
    await throttled.p.step(request(), () => {});
    clock += 100;
    await throttled.p.step(request(), () => {});
    expect(sleeps).toEqual([4_000]);
  });
});

describe('Google configuration', () => {
  const base = {
    apiKey: 'k',
    model: MODEL,
    billingTier: 'free' as const,
    maxTokens: 1,
    timeoutMs: 1,
    maxRetries: 0,
    minRequestIntervalMs: 0,
    client: fakeClient([]).client,
  };

  it('refuses any model other than gemini-3.5-flash-lite', () => {
    for (const model of [
      'gemini-3.6-flash',
      'gemini-2.5-flash',
      'gemini-4-carbon',
      'gemini-3.5-flash-lite-preview',
    ])
      expect(() => createGoogleProvider({ ...base, model })).toThrow(GoogleConfigError);
  });

  it('refuses to start without the free-tier attestation or the key', () => {
    expect(() => createGoogleProvider({ ...base, billingTier: undefined })).toThrow(
      /GOOGLE_BILLING_TIER=free/,
    );
    expect(() => createGoogleProvider({ ...base, apiKey: '' })).toThrow(/GOOGLE_API_KEY/);
  });

  it('is selected by LLM_PROVIDER=google with no discovery request; a bad config does not fall back', async () => {
    const settings: ProviderSettings = {
      LLM_PROVIDER: 'google',
      LLM_MODEL: 'claude-opus-5-5',
      ANTHROPIC_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
      OPENROUTER_MODEL: 'z-ai/glm-5.3:free',
      OPENROUTER_MIN_REQUEST_INTERVAL_MS: 0,
      GOOGLE_API_KEY: 'test-key-not-real',
      GOOGLE_MODEL: MODEL,
      GOOGLE_BILLING_TIER: 'free',
      GOOGLE_MIN_REQUEST_INTERVAL_MS: 0,
      LLM_MAX_TOKENS: 16000,
      LLM_EFFORT: 'medium',
      LLM_TIMEOUT_MS: 120000,
      LLM_MAX_RETRIES: 2,
      LLM_REFUSAL_FALLBACK: true,
    };
    let fetched = 0;
    const configured = await createConfiguredProvider(settings, {
      fetch: async () => {
        fetched += 1;
        throw new Error('no network');
      },
    });
    expect(configured.provider).toMatchObject({ name: 'google', model: MODEL });
    expect(configured.verification).toBeNull();
    expect(fetched).toBe(0);
    await expect(
      createConfiguredProvider({ ...settings, GOOGLE_BILLING_TIER: undefined }),
    ).rejects.toBeInstanceOf(GoogleConfigError);
  });
});
