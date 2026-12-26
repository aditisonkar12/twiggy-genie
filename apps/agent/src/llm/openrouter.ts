import { randomUUID } from 'node:crypto';
import { FREE_OPENROUTER_MODEL } from '@twiggy/config';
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
 * OpenRouter provider (OpenAI-compatible Chat Completions, streamed), for
 * FREE models only. Cost protection, in layers:
 *  1. Configuration accepts only a pinned `author/model:free` ID (@twiggy/config).
 *  2. The provider can only be built from a fresh pricing verification that
 *     lists EVERY endpoint of that model at price 0 (verifyFreeModel).
 *  3. Every request pins that one model (no `models` fallback list, no
 *     `route`), forbids provider fallbacks and caps the price at 0
 *     (`provider.max_price`).
 *  4. A response served by another model, or reporting a non-zero cost, is
 *     rejected (the turn fails; nothing is retried on a paid model).
 * The key is sent only in the Authorization header and never logged.
 * Tool execution stays with the orchestrator and its policy gate: this file
 * only turns model output into text and tool-call proposals.
 */

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export class ProviderConfigError extends Error {
  override readonly name = 'ProviderConfigError';
}

export interface FreeModelVerification {
  model: string;
  /** Every serving endpoint and its listed prices (USD per token, as strings). */
  endpoints: { provider: string; pricing: Record<string, string> }[];
  checkedAt: string;
  source: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function assertFreeModelId(model: string): void {
  if (!FREE_OPENROUTER_MODEL.test(model)) {
    throw new ProviderConfigError(
      `OpenRouter model "${model}" is not a pinned free model (author/model:free).`,
    );
  }
}

/**
 * Verifies against OpenRouter's public endpoints listing that every endpoint
 * of the model is priced at exactly 0 for every priced unit. Throws
 * ProviderConfigError otherwise (including when pricing cannot be read).
 */
export async function verifyFreeModel(options: {
  model: string;
  fetch?: FetchLike;
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<FreeModelVerification> {
  assertFreeModelId(options.model);
  const url = `${options.baseUrl ?? OPENROUTER_BASE_URL}/models/${options.model}/endpoints`;
  let body: unknown;
  try {
    const response = await (options.fetch ?? fetch)(url, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new ProviderConfigError(
      `Could not verify the pricing of ${options.model} (${error instanceof Error ? error.message : 'unknown error'}); refusing to use it.`,
    );
  }
  const data = (body as { data?: { endpoints?: unknown } })?.data;
  const endpoints = Array.isArray(data?.endpoints) ? data.endpoints : [];
  if (endpoints.length === 0)
    throw new ProviderConfigError(
      `OpenRouter lists no endpoint for ${options.model}; refusing to use it.`,
    );
  const checked = endpoints.map((e: { provider_name?: unknown; pricing?: unknown }) => {
    const pricing = (e.pricing ?? {}) as Record<string, unknown>;
    const prices = Object.entries(pricing).filter(([k]) => k !== 'discount');
    const paid = prices.filter(
      ([, v]) => !(typeof v === 'string' || typeof v === 'number') || Number(v) !== 0,
    );
    if (prices.length === 0 || paid.length > 0)
      throw new ProviderConfigError(
        `${options.model} has a priced endpoint (${String(e.provider_name)}: ${paid.map(([k]) => k).join(', ') || 'no prices listed'}); refusing to use it.`,
      );
    return {
      provider: String(e.provider_name ?? 'unknown'),
      pricing: Object.fromEntries(prices.map(([k, v]) => [k, String(v)])),
    };
  });
  return {
    model: options.model,
    endpoints: checked,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    source: url,
  };
}

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  maxTokens: number;
  timeoutMs: number;
  /** Retries of the model call itself on 429/5xx/network errors (never of tool calls). */
  maxRetries: number;
  /** Minimum gap between requests (free tier: 20 requests/minute). */
  minRequestIntervalMs: number;
  /** Result of verifyFreeModel for exactly this model. */
  verification: FreeModelVerification;
  baseUrl?: string;
  /** Tests only. */
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/* ------------------------------ message mapping ------------------------------ */

type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: {
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export function toChatMessages(system: string, messages: LlmMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
      const calls = m.parts.flatMap((p) =>
        p.type === 'tool_call'
          ? [
              {
                id: p.id,
                type: 'function' as const,
                function: { name: p.name, arguments: JSON.stringify(p.input) },
              },
            ]
          : [],
      );
      out.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
      continue;
    }
    // Tool results first (they answer the previous assistant message), then any text.
    for (const p of m.parts) {
      if (p.type === 'tool_result') {
        // The error flag is carried in the text: results already start with "ERROR"/"BLOCKED ..." when they failed.
        out.push({ role: 'tool', tool_call_id: p.toolCallId, content: p.content });
      }
    }
    const text = m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

function mapFinish(reason: string | null): StopReason {
  if (reason === 'stop') return 'end_turn';
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  return 'other';
}

/**
 * Sanitizes a provider error for diagnostics: control characters removed,
 * anything that looks like a credential or bearer token redacted, URL query
 * strings dropped, length capped. Only the provider's own error text and the
 * upstream provider name are used; request content is never included.
 */
export function sanitizeDiagnostic(text: string): string {
  return text
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/(https?:\/\/[^\s?#]+)\?\S*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** "<upstream provider>: <raw upstream reason>" or the top-level message, sanitized. */
export function upstreamDetail(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as { message?: unknown; metadata?: { provider_name?: unknown; raw?: unknown } };
  const raw = e.metadata?.raw;
  const rawText =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object'
        ? String(
            (raw as { message?: unknown; error?: { message?: unknown } }).error?.message ??
              (raw as { message?: unknown }).message ??
              '',
          )
        : '';
  const provider = typeof e.metadata?.provider_name === 'string' ? e.metadata.provider_name : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const text = [provider, rawText || message].filter(Boolean).join(': ');
  return text ? sanitizeDiagnostic(text) : undefined;
}

function errorForStatus(status: number, message: string, detail?: string): LlmError {
  const error = errorForStatusBase(status, message);
  if (detail) error.detail = `HTTP ${status}: ${detail}`;
  return error;
}

function errorForStatusBase(status: number, message: string): LlmError {
  if (status === 401 || status === 403)
    return new LlmError('LLM_AUTH', 'The language model rejected the configured credentials.');
  if (status === 402) {
    // Payment required (e.g. a negative balance): never retried, never rerouted.
    const error = new LlmError(
      'LLM_UNAVAILABLE',
      'The free model is unavailable for this account (payment required). No paid model is used.',
    );
    (error as LlmError & { noRetry?: boolean }).noRetry = true;
    return error;
  }
  if (status === 429)
    return new LlmError(
      'LLM_RATE_LIMITED',
      'The language model is busy. Please try again shortly.',
    );
  if (status === 408)
    return new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.');
  if (status >= 500)
    return new LlmError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.');
  return new LlmError(
    'LLM_BAD_RESPONSE',
    `The language model returned an error (status ${status}). ${message}`.trim(),
  );
}

const RETRYABLE = new Set(['LLM_RATE_LIMITED', 'LLM_UNAVAILABLE', 'LLM_TIMEOUT']);

/** True when the served model is the configured one (OpenRouter may report the dated canonical slug). */
export function sameModel(requested: string, served: string | undefined): boolean {
  if (!served) return true;
  const base = requested.replace(/:free$/, '');
  return (
    served === requested ||
    served === base ||
    served.startsWith(`${base}-`) ||
    served.startsWith(`${base}:`)
  );
}

/* ------------------------------ provider ------------------------------ */

export function createOpenRouterProvider(options: OpenRouterOptions): LlmProvider {
  assertFreeModelId(options.model);
  if (options.verification.model !== options.model)
    throw new ProviderConfigError(
      'The pricing verification is for a different model; refusing to start.',
    );
  if (!options.apiKey) throw new ProviderConfigError('OPENROUTER_API_KEY is required.');
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());
  const baseUrl = options.baseUrl ?? OPENROUTER_BASE_URL;
  let nextSlot = 0;

  /** Serialises request starts at least minRequestIntervalMs apart. */
  const throttle = async () => {
    const at = Math.max(now(), nextSlot);
    nextSlot = at + options.minRequestIntervalMs;
    const wait = at - now();
    if (wait > 0) await sleep(wait);
  };

  async function once(request: LlmRequest, onText: (delta: string) => void): Promise<LlmStep> {
    await throttle();
    if (request.signal.aborted) throw new LlmError('LLM_ABORTED', 'The request was cancelled.');
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const body = {
      model: options.model,
      messages: toChatMessages(request.system, request.messages),
      tools: request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      })),
      tool_choice: 'auto',
      stream: true,
      max_tokens: options.maxTokens,
      // Exactly this model, on a free endpoint, with no fallback to anything else.
      provider: {
        allow_fallbacks: false,
        require_parameters: true,
        max_price: { prompt: 0, completion: 0, request: 0 },
      },
    };

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          'content-type': 'application/json',
          'x-title': 'Twiggy Genie',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      if (request.signal.aborted) throw new LlmError('LLM_ABORTED', 'The request was cancelled.');
      if (timeout.aborted)
        throw new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.');
      throw new LlmError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.');
    }
    if (!response.ok || !response.body) {
      let message = '';
      let detail: string | undefined;
      try {
        const err = (await response.json()) as { error?: { message?: unknown } };
        message =
          typeof err.error?.message === 'string'
            ? sanitizeDiagnostic(err.error.message).slice(0, 200)
            : '';
        detail = upstreamDetail(err.error);
      } catch {
        /* no JSON body */
      }
      const error = errorForStatus(response.status, message, detail);
      (error as LlmError & { retryAfterMs?: number }).retryAfterMs =
        Number(response.headers.get('retry-after')) * 1000 || undefined;
      throw error;
    }

    let text = '';
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finish: string | null = null;
    let served: string | undefined;
    let usage: {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    } | null = null;

    const handle = (chunk: Record<string, unknown>) => {
      if (chunk.error) {
        const e = chunk.error as { code?: unknown; message?: unknown };
        throw errorForStatus(
          Number(e.code) || 502,
          typeof e.message === 'string' ? sanitizeDiagnostic(e.message).slice(0, 200) : '',
          upstreamDetail(e),
        );
      }
      if (typeof chunk.model === 'string') served = chunk.model;
      if (chunk.usage) usage = chunk.usage as typeof usage;
      const choice = (
        chunk.choices as
          | { delta?: Record<string, unknown>; finish_reason?: string | null }[]
          | undefined
      )?.[0];
      if (!choice) return;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        onText(delta.content);
      }
      for (const tc of (delta.tool_calls ?? []) as {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[]) {
        const index = tc.index ?? 0;
        const entry = calls.get(index) ?? { id: '', name: '', args: '' };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.args += tc.function.arguments;
        calls.set(index, entry);
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line.startsWith('data:')) continue; // SSE comments (": OPENROUTER PROCESSING") and blank lines
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            done = true;
            break;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            throw new LlmError('LLM_BAD_RESPONSE', 'The language model stream could not be read.');
          }
          handle(parsed);
        }
      }
    } catch (error) {
      if (error instanceof LlmError) throw error;
      if (request.signal.aborted) throw new LlmError('LLM_ABORTED', 'The request was cancelled.');
      if (timeout.aborted)
        throw new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.');
      throw new LlmError('LLM_UNAVAILABLE', 'The language model stream was interrupted.');
    } finally {
      reader.releaseLock();
    }

    if (!sameModel(options.model, served))
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        'The response came from a different model than the configured one.',
      );
    const u = usage as {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    } | null;
    if (u && typeof u.cost === 'number' && u.cost > 0)
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        'The response reported a non-zero cost; refusing to continue on a paid route.',
      );
    if (finish === null)
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        'The language model stream ended without a finish reason.',
      );
    if (finish === 'error')
      throw new LlmError('LLM_UNAVAILABLE', 'The language model reported an error.');

    const parts: ContentPart[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const [, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!call.name) throw new LlmError('LLM_BAD_RESPONSE', 'A tool call had no name.');
      let input: unknown;
      try {
        input = call.args.trim() === '' ? {} : JSON.parse(call.args);
      } catch {
        // A malformed (possibly truncated) argument string is never executed.
        throw new LlmError(
          'LLM_BAD_RESPONSE',
          `The arguments of ${call.name} were not valid JSON.`,
        );
      }
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new LlmError('LLM_BAD_RESPONSE', `The arguments of ${call.name} were not an object.`);
      parts.push({
        type: 'tool_call',
        id: call.id || `call_${randomUUID().replace(/-/g, '')}`,
        name: call.name,
        input: input as Record<string, unknown>,
      });
    }
    const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      parts,
      // Some providers report "stop" even when they returned tool calls.
      stopReason: calls.size > 0 && finish === 'stop' ? 'tool_use' : mapFinish(finish),
      providerReplay: undefined,
      usage: u
        ? {
            inputTokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
            outputTokens: u.completion_tokens ?? 0,
            cacheReadInputTokens: cached,
            cacheCreationInputTokens: 0,
            ...(typeof u.cost === 'number' ? { costUsd: u.cost } : {}),
          }
        : { inputTokens: 0, outputTokens: 0, unavailable: true },
    };
  }

  return {
    name: 'openrouter',
    model: options.model,
    async step(request, onText) {
      for (let attempt = 0; ; attempt++) {
        let emitted = false;
        try {
          return await once(request, (delta) => {
            emitted = true;
            onText(delta);
          });
        } catch (error) {
          const e =
            error instanceof LlmError
              ? error
              : new LlmError(
                  'LLM_BAD_RESPONSE',
                  'The language model response could not be processed.',
                );
          // Never retry once text reached the user, after cancellation, or for non-transient errors.
          if (
            emitted ||
            request.signal.aborted ||
            !RETRYABLE.has(e.code) ||
            (e as LlmError & { noRetry?: boolean }).noRetry ||
            attempt >= options.maxRetries
          )
            throw e;
          const hinted = (e as LlmError & { retryAfterMs?: number }).retryAfterMs;
          await sleep(Math.min(30_000, hinted ?? 2_000 * 2 ** attempt));
        }
      }
    },
  };
}

/** Verifies the model is free, then builds the provider. */
export async function createVerifiedOpenRouterProvider(
  options: Omit<OpenRouterOptions, 'verification'>,
): Promise<{ provider: LlmProvider; verification: FreeModelVerification }> {
  const verification = await verifyFreeModel({
    model: options.model,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  });
  return { provider: createOpenRouterProvider({ ...options, verification }), verification };
}
