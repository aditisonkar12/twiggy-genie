import { randomUUID } from 'node:crypto';
import {
  ApiError,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  GoogleGenAI,
  type Part,
} from '@google/genai';
import { sanitizeDiagnostic } from './openrouter.js';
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
 * Google Gemini provider (official @google/genai SDK, GenerateContent API,
 * streamed), restricted to the Gemini API FREE TIER:
 *  - exactly one model is accepted (GOOGLE_MODEL, validated in @twiggy/config);
 *  - the provider will not start without the operator's attestation that the
 *    key's billing account is on the Free Tier (the API cannot report the tier);
 *  - no fallback model, no model discovery calls, and the SDK's own retries
 *    are off; quota errors (429) are never retried and never rerouted;
 *  - requests are spaced to stay under the free tier's requests-per-minute.
 *
 * Gemini 3 attaches `thoughtSignature`s to its output parts. They must be sent
 * back within the current turn, so the model's raw Content of each step is
 * kept in `providerReplay` (the same mechanism Anthropic thinking uses) and
 * replayed verbatim inside the turn's tool loop. Earlier turns are rebuilt
 * from stored text and tool calls; Gemini validates signatures only in the
 * current turn. The model only proposes tool calls: the agent's policy gate
 * and the backend decide.
 */

export const GOOGLE_FREE_TIER_MODEL = 'gemini-3.5-flash-lite';

export class GoogleConfigError extends Error {
  override readonly name = 'GoogleConfigError';
}

/** The subset of the SDK client this provider uses (injectable in tests). */
export interface GoogleGenerateClient {
  models: {
    generateContentStream(
      params: GenerateContentParameters,
    ): Promise<AsyncGenerator<GenerateContentResponse>>;
  };
}

export interface GoogleOptions {
  apiKey: string;
  model: string;
  /** Operator attestation from AI Studio; only 'free' is accepted. */
  billingTier: 'free' | undefined;
  maxTokens: number;
  timeoutMs: number;
  /** Retries of the model call on 5xx/network errors only (never 429 quota errors, never tool calls). */
  maxRetries: number;
  minRequestIntervalMs: number;
  /** Tests only. */
  client?: GoogleGenerateClient;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/* ------------------------------ message mapping ------------------------------ */

/** Builds Gemini contents. Assistant steps of the current turn are replayed verbatim (thought signatures). */
export function toGeminiContents(messages: LlmMessage[]): Content[] {
  const names = new Map<string, string>();
  for (const m of messages)
    for (const p of m.parts) if (p.type === 'tool_call') names.set(p.id, p.name);

  const out: Content[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      if (Array.isArray(m.providerReplay) && m.providerReplay.length > 0) {
        out.push({ role: 'model', parts: m.providerReplay as Part[] });
        continue;
      }
      const parts: Part[] = [];
      for (const p of m.parts) {
        if (p.type === 'text' && p.text) parts.push({ text: p.text });
        if (p.type === 'tool_call')
          parts.push({ functionCall: { id: p.id, name: p.name, args: p.input } });
      }
      if (parts.length > 0) out.push({ role: 'model', parts });
      continue;
    }
    const parts: Part[] = [];
    for (const p of m.parts) {
      if (p.type === 'tool_result') {
        parts.push({
          functionResponse: {
            id: p.toolCallId,
            name: names.get(p.toolCallId) ?? 'unknown_tool',
            response: p.isError ? { error: p.content } : { output: p.content },
          },
        });
      }
    }
    for (const p of m.parts) if (p.type === 'text' && p.text) parts.push({ text: p.text });
    if (parts.length > 0) out.push({ role: 'user', parts });
  }
  return out;
}

const REFUSAL_FINISH = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'LANGUAGE',
]);
const BAD_CALL_FINISH = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
]);

function mapFinish(reason: string | undefined, hasCalls: boolean): StopReason {
  if (reason === 'STOP') return hasCalls ? 'tool_use' : 'end_turn';
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  if (reason && REFUSAL_FINISH.has(reason)) return 'refusal';
  return hasCalls ? 'tool_use' : 'other';
}

/** True when the served model version is the configured model (or a version of it). */
export function sameGeminiModel(requested: string, served: string | undefined): boolean {
  if (!served) return true;
  const name = served.replace(/^models\//, '');
  return name === requested || name.startsWith(`${requested}-`);
}

function withDetail(error: LlmError, detail: string | undefined, noRetry = false): LlmError {
  if (detail) error.detail = detail;
  if (noRetry) (error as LlmError & { noRetry?: boolean }).noRetry = true;
  return error;
}

/** Maps SDK/API errors to stable codes, keeping a sanitized diagnostic. */
export function mapGoogleError(
  error: unknown,
  signal: AbortSignal,
  timeout: AbortSignal,
): LlmError {
  if (error instanceof LlmError) return error;
  if (signal.aborted) return new LlmError('LLM_ABORTED', 'The request was cancelled.');
  if (timeout.aborted)
    return new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.');
  const status =
    error instanceof ApiError ? error.status : Number((error as { status?: unknown })?.status);
  const detail =
    error instanceof Error
      ? sanitizeDiagnostic(`HTTP ${Number.isFinite(status) ? status : '?'}: ${error.message}`)
      : undefined;
  // Google reports an invalid or missing key as 400 INVALID_ARGUMENT with reason API_KEY_INVALID.
  const keyRejected =
    error instanceof Error && /API_KEY_INVALID|API key not valid/i.test(error.message);
  if (status === 401 || status === 403 || keyRejected)
    return withDetail(
      new LlmError('LLM_AUTH', 'The language model rejected the configured credentials.'),
      detail,
      true,
    );
  if (status === 429)
    // Free-tier quota or rate limit: never retried here, never sent to another model.
    return withDetail(
      new LlmError('LLM_RATE_LIMITED', 'The language model is busy. Please try again shortly.'),
      detail,
      true,
    );
  if (status === 408)
    return withDetail(
      new LlmError('LLM_TIMEOUT', 'The language model took too long to respond.'),
      detail,
    );
  if (Number.isFinite(status) && status >= 500)
    return withDetail(
      new LlmError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.'),
      detail,
    );
  if (Number.isFinite(status) && status >= 400)
    return withDetail(
      new LlmError('LLM_BAD_RESPONSE', `The language model returned an error (status ${status}).`),
      detail,
      true,
    );
  return withDetail(
    new LlmError('LLM_UNAVAILABLE', 'The language model is temporarily unavailable.'),
    detail,
  );
}

const RETRYABLE = new Set(['LLM_UNAVAILABLE', 'LLM_TIMEOUT']);

/* ------------------------------ provider ------------------------------ */

export function createGoogleProvider(options: GoogleOptions): LlmProvider {
  if (options.model !== GOOGLE_FREE_TIER_MODEL)
    throw new GoogleConfigError(
      `Only ${GOOGLE_FREE_TIER_MODEL} is allowed (got "${options.model}").`,
    );
  if (options.billingTier !== 'free')
    throw new GoogleConfigError(
      'GOOGLE_BILLING_TIER=free is required: confirm in AI Studio that the key is on the Free Tier.',
    );
  if (!options.apiKey) throw new GoogleConfigError('GOOGLE_API_KEY is required.');
  // No retryOptions: the SDK then makes exactly one attempt per call (retries are decided below).
  const client: GoogleGenerateClient =
    options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());
  let nextSlot = 0;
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

    const replay: Part[] = [];
    const calls: { id: string; name: string; args: unknown }[] = [];
    let text = '';
    let finish: string | undefined;
    let served: string | undefined;
    let blocked: string | undefined;
    let usage: GenerateContentResponse['usageMetadata'];
    try {
      const stream = await client.models.generateContentStream({
        model: options.model,
        contents: toGeminiContents(request.messages),
        config: {
          systemInstruction: request.system,
          maxOutputTokens: options.maxTokens,
          tools: [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: t.inputSchema,
              })),
            },
          ],
          // The orchestrator executes tools (after its policy gate), never the SDK.
          automaticFunctionCalling: { disable: true },
          abortSignal: signal,
        },
      });
      for await (const chunk of stream) {
        if (chunk.modelVersion) served = chunk.modelVersion;
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        if (chunk.promptFeedback?.blockReason) blocked = String(chunk.promptFeedback.blockReason);
        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) finish = String(candidate.finishReason);
        for (const part of candidate?.content?.parts ?? []) {
          if (part.thought) {
            replay.push(part); // thought summaries are never shown, only replayed
            continue;
          }
          if (part.functionCall) {
            calls.push({
              id: part.functionCall.id ?? '',
              name: part.functionCall.name ?? '',
              args: part.functionCall.args,
            });
            replay.push(part);
            continue;
          }
          if (typeof part.text === 'string') {
            if (part.text) {
              text += part.text;
              onText(part.text);
            }
            // Merge streamed text into one part, keeping a signature if one arrives.
            const last = replay[replay.length - 1];
            if (
              last &&
              typeof last.text === 'string' &&
              !last.thought &&
              !last.functionCall &&
              !last.thoughtSignature
            ) {
              last.text += part.text;
              if (part.thoughtSignature) last.thoughtSignature = part.thoughtSignature;
            } else {
              replay.push({ ...part });
            }
            continue;
          }
          if (part.thoughtSignature) replay.push(part);
        }
      }
    } catch (error) {
      throw mapGoogleError(error, request.signal, timeout);
    }

    if (!sameGeminiModel(options.model, served))
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        'The response came from a different model than the configured one.',
      );
    if (blocked) {
      return { parts: [], stopReason: 'refusal', providerReplay: undefined, usage: usageOf(usage) };
    }
    if (finish && BAD_CALL_FINISH.has(finish))
      // A malformed or unexpected function call is never executed.
      throw withDetail(
        new LlmError('LLM_BAD_RESPONSE', 'The model produced an invalid tool call.'),
        `finishReason ${finish}`,
      );
    if (!finish)
      throw new LlmError(
        'LLM_BAD_RESPONSE',
        'The language model stream ended without a finish reason.',
      );

    const parts: ContentPart[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const call of calls) {
      if (!call.name) throw new LlmError('LLM_BAD_RESPONSE', 'A tool call had no name.');
      const input = call.args ?? {};
      if (typeof input !== 'object' || Array.isArray(input))
        throw new LlmError('LLM_BAD_RESPONSE', `The arguments of ${call.name} were not an object.`);
      const id = call.id || `call_${randomUUID().replace(/-/g, '')}`;
      // Keep the ID the replayed part carries identical to the one the tool result will use.
      const replayed = replay.find(
        (p) =>
          p.functionCall &&
          p.functionCall.name === call.name &&
          (p.functionCall.id ?? '') === call.id,
      );
      if (replayed?.functionCall && !replayed.functionCall.id)
        replayed.functionCall = { ...replayed.functionCall, id };
      parts.push({
        type: 'tool_call',
        id,
        name: call.name,
        input: input as Record<string, unknown>,
      });
    }
    return {
      parts,
      stopReason: mapFinish(finish, calls.length > 0),
      providerReplay: replay.length > 0 ? replay : undefined,
      usage: usageOf(usage),
    };
  }

  return {
    name: 'google',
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
          if (
            emitted ||
            request.signal.aborted ||
            !RETRYABLE.has(e.code) ||
            (e as LlmError & { noRetry?: boolean }).noRetry ||
            attempt >= options.maxRetries
          )
            throw e;
          await sleep(Math.min(30_000, 2_000 * 2 ** attempt));
        }
      }
    },
  };
}

/** Usage from Gemini metadata. Output includes thinking tokens (billed as output); cached prompt tokens are separate. */
function usageOf(u: GenerateContentResponse['usageMetadata']): LlmStep['usage'] {
  if (!u) return { inputTokens: 0, outputTokens: 0, unavailable: true };
  const cached = u.cachedContentTokenCount ?? 0;
  const thinking = u.thoughtsTokenCount ?? 0;
  return {
    inputTokens: Math.max(0, (u.promptTokenCount ?? 0) - cached) + (u.toolUsePromptTokenCount ?? 0),
    outputTokens: (u.candidatesTokenCount ?? 0) + thinking,
    cacheReadInputTokens: cached,
    cacheCreationInputTokens: 0,
    thinkingTokens: thinking,
  };
}
