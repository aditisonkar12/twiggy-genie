import type { AgentEnv } from '@twiggy/config';
import { createAnthropicProvider } from './anthropic.js';
import { createGoogleProvider } from './google.js';
import { createVerifiedOpenRouterProvider, type FreeModelVerification } from './openrouter.js';
import type { LlmProvider } from './types.js';

/*
 * Builds the provider selected by LLM_PROVIDER from validated configuration.
 * The schema guarantees the selected provider's key; keys are passed to the
 * provider only and never logged. There is no fallback between providers and
 * never to the scripted mock: a misconfigured provider fails to start.
 */

export type ProviderSettings = Pick<
  AgentEnv,
  | 'LLM_PROVIDER'
  | 'LLM_MODEL'
  | 'ANTHROPIC_API_KEY'
  | 'OPENROUTER_API_KEY'
  | 'OPENROUTER_MODEL'
  | 'OPENROUTER_MIN_REQUEST_INTERVAL_MS'
  | 'GOOGLE_API_KEY'
  | 'GOOGLE_MODEL'
  | 'GOOGLE_BILLING_TIER'
  | 'GOOGLE_MIN_REQUEST_INTERVAL_MS'
  | 'LLM_MAX_TOKENS'
  | 'LLM_EFFORT'
  | 'LLM_TIMEOUT_MS'
  | 'LLM_MAX_RETRIES'
  | 'LLM_REFUSAL_FALLBACK'
>;

export interface ConfiguredProvider {
  provider: LlmProvider;
  /** Free-pricing verification (openrouter only). */
  verification: FreeModelVerification | null;
}

export async function createConfiguredProvider(
  env: ProviderSettings,
  options: { fetch?: (input: string, init?: RequestInit) => Promise<Response> } = {},
): Promise<ConfiguredProvider> {
  if (env.LLM_PROVIDER === 'google') {
    // No discovery or pricing call: the model is fixed by configuration and the
    // Free Tier is the operator's attestation (the API does not report the tier).
    return {
      provider: createGoogleProvider({
        apiKey: env.GOOGLE_API_KEY ?? '',
        model: env.GOOGLE_MODEL,
        billingTier: env.GOOGLE_BILLING_TIER,
        maxTokens: env.LLM_MAX_TOKENS,
        timeoutMs: env.LLM_TIMEOUT_MS,
        maxRetries: env.LLM_MAX_RETRIES,
        minRequestIntervalMs: env.GOOGLE_MIN_REQUEST_INTERVAL_MS,
      }),
      verification: null,
    };
  }
  if (env.LLM_PROVIDER === 'openrouter') {
    const { provider, verification } = await createVerifiedOpenRouterProvider({
      apiKey: env.OPENROUTER_API_KEY ?? '',
      model: env.OPENROUTER_MODEL,
      maxTokens: env.LLM_MAX_TOKENS,
      timeoutMs: env.LLM_TIMEOUT_MS,
      maxRetries: env.LLM_MAX_RETRIES,
      minRequestIntervalMs: env.OPENROUTER_MIN_REQUEST_INTERVAL_MS,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    return { provider, verification };
  }
  return {
    provider: createAnthropicProvider({
      apiKey: env.ANTHROPIC_API_KEY ?? '',
      model: env.LLM_MODEL,
      maxTokens: env.LLM_MAX_TOKENS,
      effort: env.LLM_EFFORT,
      timeoutMs: env.LLM_TIMEOUT_MS,
      maxRetries: env.LLM_MAX_RETRIES,
      refusalFallback: env.LLM_REFUSAL_FALLBACK,
    }),
    verification: null,
  };
}
