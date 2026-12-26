/*
 * Model price table (USD per million tokens). Costs are computed ONLY from the
 * provider's reported token usage and a price listed here for the exact model
 * ID; for any other model the cost is reported as unavailable.
 *
 * Source: Anthropic pricing for Claude Opus 5.5 as given in the Claude API
 * reference bundled with Claude Code 2.1.327 (shared/models.md: "$4 / $20 per
 * MTok; cache reads $0.20"; shared/prompt-caching.md: 5-minute cache writes
 * cost 1.25x the input price). Checked 2026-12-26. Re-check before quoting.
 */

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
  source: string;
  checkedOn: string;
}

export const PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-opus-5-5': {
    inputPerMTok: 4,
    outputPerMTok: 20,
    cacheReadPerMTok: 0.2,
    cacheWritePerMTok: 5,
    source:
      'Anthropic list price for claude-opus-5-5 (Claude API reference bundled with Claude Code 2.1.327: models.md, prompt-caching.md)',
    checkedOn: '2026-12-26',
  },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** Cost in USD, or null when the model has no known price. Output tokens include thinking tokens. */
export function costUsd(model: string, usage: TokenUsage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  return (
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      usage.cacheReadInputTokens * price.cacheReadPerMTok +
      usage.cacheCreationInputTokens * price.cacheWritePerMTok) /
    1_000_000
  );
}

/**
 * Price basis for an OpenRouter :free model, from the verification made at
 * provider start (every endpoint listed at 0). Cost is then 0 by that listing;
 * provider-reported per-request cost, when present, takes precedence.
 */
export function freePriceFrom(v: {
  model: string;
  checkedAt: string;
  source: string;
  endpoints: unknown[];
}): ModelPrice {
  return {
    inputPerMTok: 0,
    outputPerMTok: 0,
    cacheReadPerMTok: 0,
    cacheWritePerMTok: 0,
    source: `OpenRouter endpoints listing for ${v.model} (${v.source}): all ${v.endpoints.length} endpoint(s) priced 0`,
    checkedOn: v.checkedAt,
  };
}

/** USD cost from a price, or null when no price is known. */
export function costFromPrice(price: ModelPrice | null, usage: TokenUsage): number | null {
  if (!price) return null;
  return (
    (usage.inputTokens * price.inputPerMTok +
      usage.outputTokens * price.outputPerMTok +
      usage.cacheReadInputTokens * price.cacheReadPerMTok +
      usage.cacheCreationInputTokens * price.cacheWritePerMTok) /
    1_000_000
  );
}

/**
 * Price basis for the Gemini API Free Tier. Google's pricing page lists
 * gemini-3.5-flash-lite as "Free of charge" for input and output on the Free
 * Tier (Paid Tier: $0.30 / $2.50 per 1M tokens). Whether the key is on the Free
 * Tier is the operator's attestation (GOOGLE_BILLING_TIER=free): the API does
 * not report it.
 */
export function googleFreeTierPrice(model: string): ModelPrice {
  return {
    inputPerMTok: 0,
    outputPerMTok: 0,
    cacheReadPerMTok: 0,
    cacheWritePerMTok: 0,
    source: `Google Gemini API pricing page, ${model} Free Tier: input and output "Free of charge" (Paid Tier would be $0.30 input / $2.50 output per 1M tokens); Free Tier attested by the operator (GOOGLE_BILLING_TIER=free)`,
    checkedOn: '2026-12-26',
  };
}
