// Canonical per-million-token pricing for models in gskills' evaluation runner, synced to live provider
// endpoints on each row's verified_on date and checked against the pinned gstack-evals price table.
// Runtime spend caps are enforced strictly by the pinned gstack-evals metering proxy; this module
// drives local dry-run cost estimates, budget checks, and reporting tables.

export interface ModelPriceRow {
  /** Canonical policy model id (the key in runner/policy.json). */
  model: string;
  /** Provider-qualified price key matching gstack-evals' metering table. */
  price_id: string;
  provider: "anthropic" | "openai" | "openrouter";
  /** USD per 1M fresh input tokens. */
  input: number;
  /** USD per 1M output/reasoning tokens. */
  output: number;
  /** USD per 1M cached input read tokens. */
  cache_read: number;
  /** Date these rates were verified against provider endpoints (YYYY-MM-DD). */
  verified_on: string;
}

export const RUNNER_MODEL_PRICING: Readonly<Record<string, ModelPriceRow>> = {
  "claude-opus-5-6": {
    model: "claude-opus-5-6",
    price_id: "anthropic:claude-opus-5-6",
    provider: "anthropic",
    input: 4.0,
    output: 20.0,
    cache_read: 0.2,
    verified_on: "2026-12-23",
  },
  "claude-opus-5-5": {
    model: "claude-opus-5-5",
    price_id: "anthropic:claude-opus-5-5",
    provider: "anthropic",
    input: 4.0,
    output: 20.0,
    cache_read: 0.2,
    verified_on: "2026-12-08",
  },
  "google/gemini-4-carbon": {
    model: "google/gemini-4-carbon",
    price_id: "openrouter:google/gemini-4-carbon",
    provider: "openrouter",
    input: 4.0,
    output: 20.0,
    cache_read: 0.2,
    verified_on: "2026-12-08",
  },
  "google/gemini-4-neon": {
    model: "google/gemini-4-neon",
    price_id: "openrouter:google/gemini-4-neon",
    provider: "openrouter",
    input: 3.0,
    output: 15.0,
    cache_read: 0.15,
    verified_on: "2026-12-08",
  },
  "particle-ai/particle-1": {
    model: "particle-ai/particle-1",
    price_id: "openrouter:particle-ai/particle-1",
    provider: "openrouter",
    input: 0.07,
    output: 0.5,
    cache_read: 0.03,
    verified_on: "2026-12-08",
  },
  "claude-fable-5-2": {
    model: "claude-fable-5-2",
    price_id: "anthropic:claude-fable-5-2",
    provider: "anthropic",
    input: 8.0,
    output: 40.0,
    cache_read: 0.2,
    verified_on: "2026-12-08",
  },
  "gpt-6.2-astra": {
    model: "gpt-6.2-astra",
    price_id: "openai:gpt-6.2-astra",
    provider: "openai",
    input: 8.0,
    output: 40.0,
    cache_read: 0.4,
    verified_on: "2026-12-08",
  },
  "gpt-6.3-astra": {
    model: "gpt-6.3-astra",
    price_id: "openai:gpt-6.3-astra",
    provider: "openai",
    input: 8.0,
    output: 40.0,
    cache_read: 0.4,
    verified_on: "2026-12-11",
  },
  "x-ai/grok-4.7": {
    model: "x-ai/grok-4.7",
    price_id: "openrouter:x-ai/grok-4.7",
    provider: "openrouter",
    input: 2.0,
    output: 6.0,
    cache_read: 0.5,
    verified_on: "2026-12-08",
  },
  "meta/muse-spark-1.3": {
    model: "meta/muse-spark-1.3",
    price_id: "openrouter:meta/muse-spark-1.3",
    provider: "openrouter",
    input: 1.25,
    output: 4.25,
    cache_read: 0.15,
    verified_on: "2026-12-08",
  },
  "deepseek/deepseek-v4-pro": {
    model: "deepseek/deepseek-v4-pro",
    price_id: "openrouter:deepseek/deepseek-v4-pro",
    provider: "openrouter",
    input: 1.3,
    output: 2.6,
    cache_read: 0.1,
    verified_on: "2026-12-08",
  },
  "gpt-6-luna": {
    model: "gpt-6-luna",
    price_id: "openai:gpt-6-luna",
    provider: "openai",
    input: 0.1,
    output: 0.5,
    cache_read: 0.01,
    verified_on: "2026-12-08",
  },
};

const BY_PRICE_ID: ReadonlyMap<string, ModelPriceRow> = new Map(
  Object.values(RUNNER_MODEL_PRICING).map((row) => [row.price_id, row]),
);

const PRICING_ALIASES: Readonly<Record<string, string>> = {
  "anthropic/claude-opus-5-6": "claude-opus-5-6",
  "anthropic/claude-opus-5-5": "claude-opus-5-5",
  "anthropic/claude-fable-5-2": "claude-fable-5-2",
  "openai/gpt-6.2-astra": "gpt-6.2-astra",
  "openai/gpt-6.3-astra": "gpt-6.3-astra",
  "openai/gpt-6-luna": "gpt-6-luna",
  "xai/grok-4.7": "x-ai/grok-4.7",
  "openrouter:xai/grok-4.7": "x-ai/grok-4.7",
  "particle-1": "particle-ai/particle-1",
  "particle/particle-1": "particle-ai/particle-1",
  "gemini-4-carbon": "google/gemini-4-carbon",
  "gemini-4-neon": "google/gemini-4-neon",
};

/** Looks up the canonical pricing row by policy key, provider:id key, or known alias; returns null when unpriced. */
export function priceForModel(id: string): ModelPriceRow | null {
  if (!id || typeof id !== "string") return null;
  const trimmed = id.trim();
  if (Object.hasOwn(RUNNER_MODEL_PRICING, trimmed)) return RUNNER_MODEL_PRICING[trimmed]!;
  const byPrice = BY_PRICE_ID.get(trimmed);
  if (byPrice) return byPrice;
  const aliased = Object.hasOwn(PRICING_ALIASES, trimmed) ? PRICING_ALIASES[trimmed]! : null;
  if (aliased && Object.hasOwn(RUNNER_MODEL_PRICING, aliased)) return RUNNER_MODEL_PRICING[aliased]!;
  return null;
}

/** Estimates USD cost for one session given token counts in raw tokens. */
export function estimateSessionCostUsd(
  model: string,
  tokens: { freshInput?: number; cachedInput?: number; output?: number },
): number | null {
  const row = priceForModel(model);
  if (!row) return null;
  const fresh = Math.max(0, tokens.freshInput ?? 0);
  const cached = Math.max(0, tokens.cachedInput ?? 0);
  const out = Math.max(0, tokens.output ?? 0);
  const usd = (fresh * row.input + cached * row.cache_read + out * row.output) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
