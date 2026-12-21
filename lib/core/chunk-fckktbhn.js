// packages/core/src/util/model-id.ts
var EMPTY = { provider: null, model: "" };
function splitProviderModelId(input) {
  if (input === null || input === undefined)
    return EMPTY;
  const trimmed = input.trim();
  if (trimmed.length === 0)
    return EMPTY;
  const colon = trimmed.indexOf(":");
  if (colon !== -1) {
    return {
      provider: trimmed.slice(0, colon),
      model: trimmed.slice(colon + 1)
    };
  }
  const slash = trimmed.indexOf("/");
  if (slash !== -1) {
    return {
      provider: trimmed.slice(0, slash),
      model: trimmed.slice(slash + 1)
    };
  }
  return { provider: null, model: trimmed };
}

// packages/core/src/util/model-pricing.ts
var ANTHROPIC_LONG_PROMPT_THRESHOLD_TOKENS2 = 1e5;
var OPENAI_GPT63_LONG_PROMPT_THRESHOLD_TOKENS = 272000;
function priceAtPromptSize2(pricing, inputTokens) {
  const tier = pricing.long_prompt;
  if (!tier || typeof inputTokens !== "number" || !Number.isFinite(inputTokens) || inputTokens <= tier.threshold_tokens) {
    if (!tier)
      return pricing;
    const { long_prompt: _omit, ...base } = pricing;
    return base;
  }
  return {
    input: tier.input,
    output: tier.output,
    ...tier.cache_read !== undefined ? { cache_read: tier.cache_read } : {},
    ...tier.cache_write !== undefined ? { cache_write: tier.cache_write } : {}
  };
}
var ANTHROPIC_CACHE_READ_MULT2 = 0.1;
var ANTHROPIC_CACHE_WRITE_5M_MULT2 = 1.25;
function anthro(input, output, cacheReadMult = ANTHROPIC_CACHE_READ_MULT2) {
  return {
    input,
    output,
    cache_read: input * cacheReadMult,
    cache_write: input * ANTHROPIC_CACHE_WRITE_5M_MULT2
  };
}
var ANTHROPIC_BATCH_MULT2 = 0.5;
function pricingForRoute2(pricing, route) {
  if (route === "sync")
    return pricing;
  const half = (n) => n === undefined ? undefined : n * ANTHROPIC_BATCH_MULT2;
  const scale = (row) => ({
    ...row,
    input: row.input * ANTHROPIC_BATCH_MULT2,
    output: row.output * ANTHROPIC_BATCH_MULT2,
    ...row.cache_read !== undefined ? { cache_read: half(row.cache_read) } : {},
    ...row.cache_write !== undefined ? { cache_write: half(row.cache_write) } : {}
  });
  return { ...scale(pricing), ...pricing.long_prompt ? { long_prompt: scale(pricing.long_prompt) } : {} };
}
var ANTHROPIC_CACHE_READ_MULT_OVERRIDES2 = {
  "anthropic:claude-fable-5-1": 0.025,
  "anthropic:claude-fable-5-2": 0.025,
  "anthropic:claude-opus-5-5": 0.05,
  "anthropic:claude-sonnet-5-5": 0.05
};
var CANONICAL_PRICING2 = {
  "anthropic:claude-fable-5": anthro(10, 50),
  "anthropic:claude-fable-5-1": anthro(10, 50, ANTHROPIC_CACHE_READ_MULT_OVERRIDES2["anthropic:claude-fable-5-1"]),
  "anthropic:claude-fable-5-2": anthro(8, 40, ANTHROPIC_CACHE_READ_MULT_OVERRIDES2["anthropic:claude-fable-5-2"]),
  "anthropic:claude-opus-5-5": anthro(4, 20, ANTHROPIC_CACHE_READ_MULT_OVERRIDES2["anthropic:claude-opus-5-5"]),
  "anthropic:claude-opus-5": anthro(5, 25),
  "anthropic:claude-opus-4-8": anthro(5, 25),
  "anthropic:claude-opus-4-7": anthro(5, 25),
  "anthropic:claude-opus-4-6": anthro(5, 25),
  "anthropic:claude-sonnet-5-5": anthro(2, 10, ANTHROPIC_CACHE_READ_MULT_OVERRIDES2["anthropic:claude-sonnet-5-5"]),
  "anthropic:claude-sonnet-5": anthro(2, 10),
  "anthropic:claude-sonnet-4-6": anthro(3, 15),
  "anthropic:claude-haiku-5-5": {
    ...anthro(0.1, 0.5),
    long_prompt: { threshold_tokens: ANTHROPIC_LONG_PROMPT_THRESHOLD_TOKENS2, ...anthro(0.5, 2.5) }
  },
  "anthropic:claude-haiku-4-5": anthro(1, 5),
  "anthropic:claude-haiku-4-5-20251001": anthro(1, 5),
  "anthropic:claude-3-5-sonnet-20241022": anthro(3, 15),
  "anthropic:claude-3-5-haiku-20241022": anthro(0.8, 4),
  "openai:gpt-4o": { input: 2.5, output: 10 },
  "openai:gpt-4o-mini": { input: 0.15, output: 0.6 },
  "openai:gpt-5": { input: 5, output: 20 },
  "openai:gpt-5.2": { input: 1.25, output: 10 },
  "openai:gpt-5.5": { input: 4, output: 16 },
  "openai:gpt-5.6": { input: 5, output: 30 },
  "openai:gpt-5.6-sol": { input: 5, output: 30 },
  "openai:gpt-5.6-terra": { input: 2.5, output: 15 },
  "openai:gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "openai:gpt-6.1-sol": { input: 2, output: 10 },
  "openai:gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.1 },
  "openai:gpt-6-astra": { input: 10, output: 50 },
  "openai:gpt-6.2-astra": { input: 8, output: 40, cache_read: 0.4 },
  "openai:gpt-6.3-astra": {
    input: 8,
    output: 40,
    cache_read: 0.4,
    long_prompt: {
      threshold_tokens: OPENAI_GPT63_LONG_PROMPT_THRESHOLD_TOKENS,
      input: 16,
      output: 60,
      cache_read: 0.8
    }
  },
  "openai:gpt-6.1-terra": { input: 1, output: 5, cache_read: 0.05 },
  "openai:gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01 },
  "google:gemini-1.5-pro": { input: 1.25, output: 5 },
  "google:gemini-2.0-flash": { input: 0.1, output: 0.4 },
  "google:gemini-2-flash": { input: 0.1, output: 0.4 },
  "google:gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "google:gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  "google:gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "google:gemini-3.8-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
  "google:gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075 },
  "google:gemini-4-carbon": { input: 4, output: 20, cache_read: 0.2 },
  "google:gemini-4-argon": { input: 4, output: 20, cache_read: 0.2 },
  "google:gemini-4-neon": { input: 3, output: 15, cache_read: 0.15 },
  "together:meta-llama/Llama-3.3-70B-Instruct-Turbo": { input: 0.88, output: 0.88 },
  "deepseek:deepseek-chat": { input: 0.14, output: 0.28 },
  "deepseek:deepseek-flash": { input: 0.3, output: 1.2, cache_read: 0.006 },
  "deepseek:deepseek-v4-flash": { input: 0.3, output: 1.2, cache_read: 0.006 },
  "deepseek:deepseek-v4.1-flash-1017": { input: 0.3, output: 1.2, cache_read: 0.006 },
  "deepseek:deepseek-v4-pro": { input: 1.32, output: 3.96, cache_read: 0.044 },
  "xai:grok-4.7": { input: 2, output: 6, cache_read: 0.5 },
  "meta:muse-spark-1.3": { input: 1.25, output: 4.25, cache_read: 0.15 },
  "particle:particle-1": { input: 0.25, output: 1 },
  "particle:particle-ai/particle-1": { input: 0.25, output: 1 },
  "litellm:z-ai/glm-5.2": { input: 1.4, output: 4.4 },
  "openrouter:deepseek/deepseek-v4-flash-0731": { input: 0.0152, output: 1.28 },
  "openrouter:qwen/qwen3.7-flash": { input: 0.03, output: 0.13 },
  "openrouter:qwen/qwen3.6-plus": { input: 0.325, output: 1.95 }
};
var ROUTER_PRICING_PROVIDERS = new Set(["openrouter", "litellm", "together"]);
function canonicalLookup2(modelId) {
  if (!modelId)
    return;
  if (Object.hasOwn(CANONICAL_PRICING2, modelId))
    return CANONICAL_PRICING2[modelId];
  const { provider, model } = splitProviderModelId(modelId);
  if (!model || provider === "")
    return;
  const folded = canonicalFoldedView();
  if (provider !== null) {
    const key = `${provider}:${model}`;
    if (Object.hasOwn(CANONICAL_PRICING2, key))
      return CANONICAL_PRICING2[key];
    return folded[modelId.toLowerCase()] ?? folded[key.toLowerCase()];
  }
  const anthroKey = `anthropic:${model}`;
  if (Object.hasOwn(CANONICAL_PRICING2, anthroKey))
    return CANONICAL_PRICING2[anthroKey];
  const anthroFolded = folded[anthroKey.toLowerCase()];
  if (anthroFolded)
    return anthroFolded;
  return canonicalBareDirectView()[model.toLowerCase()];
}
var _canonicalFoldedView = null;
function canonicalFoldedView() {
  if (!_canonicalFoldedView) {
    const map = Object.create(null);
    for (const [k, v] of Object.entries(CANONICAL_PRICING2)) {
      map[k.toLowerCase()] = v;
    }
    _canonicalFoldedView = map;
  }
  return _canonicalFoldedView;
}
var _canonicalBareDirectView = null;
function canonicalBareDirectView() {
  if (!_canonicalBareDirectView) {
    const map = Object.create(null);
    const ambiguous = new Set;
    for (const [k, v] of Object.entries(CANONICAL_PRICING2)) {
      const colon = k.indexOf(":");
      if (colon === -1)
        continue;
      const provider = k.slice(0, colon).toLowerCase();
      if (ROUTER_PRICING_PROVIDERS.has(provider))
        continue;
      const tail = k.slice(colon + 1).toLowerCase();
      if (!tail || tail.includes("/"))
        continue;
      if (tail in map)
        ambiguous.add(tail);
      else
        map[tail] = v;
    }
    for (const dup of ambiguous)
      delete map[dup];
    _canonicalBareDirectView = map;
  }
  return _canonicalBareDirectView;
}

export { ANTHROPIC_LONG_PROMPT_THRESHOLD_TOKENS2, priceAtPromptSize2, ANTHROPIC_CACHE_READ_MULT2, ANTHROPIC_CACHE_WRITE_5M_MULT2, ANTHROPIC_BATCH_MULT2, pricingForRoute2, ANTHROPIC_CACHE_READ_MULT_OVERRIDES2, CANONICAL_PRICING2, canonicalLookup2 };
