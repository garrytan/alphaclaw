const kContractVersion = "v1";
const kPricingVersion = "2026-12-21.v1";
const kTokensPerMillion = 1_000_000;

const kFreeLocalProviders = new Set([
  "ollama",
  "llama-server",
  "llama.cpp",
  "lmstudio",
  "local",
]);

const kRouterPricingProviders = new Set(["openrouter", "litellm", "together"]);

const kReservedKeys = new Set(["__proto__", "constructor", "prototype"]);

const kCanonicalPricing = Object.freeze({
  "anthropic:claude-fable-5": Object.freeze({ input: 10, output: 50, cache_read: 1, cache_write: 12.5 }),
  "anthropic:claude-fable-5-1": Object.freeze({ input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 }),
  "anthropic:claude-fable-5-2": Object.freeze({ input: 8, output: 40, cache_read: 0.2, cache_write: 10 }),
  "anthropic:claude-opus-5-6": Object.freeze({ input: 4, output: 20, cache_read: 0.2, cache_write: 5 }),
  "anthropic:claude-opus-5-5": Object.freeze({ input: 4, output: 20, cache_read: 0.2, cache_write: 5 }),
  "anthropic:claude-opus-5": Object.freeze({ input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }),
  "anthropic:claude-opus-4-8": Object.freeze({ input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }),
  "anthropic:claude-opus-4-7": Object.freeze({ input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }),
  "anthropic:claude-opus-4-6": Object.freeze({ input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }),
  "anthropic:claude-sonnet-5-5": Object.freeze({ input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }),
  "anthropic:claude-sonnet-5": Object.freeze({ input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 }),
  "anthropic:claude-sonnet-4-6": Object.freeze({ input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }),
  "anthropic:claude-haiku-5-5": Object.freeze({
    input: 0.1,
    output: 0.5,
    cache_read: 0.01,
    cache_write: 0.125,
    long_prompt: Object.freeze({
      threshold_tokens: 100000,
      input: 0.5,
      output: 2.5,
      cache_read: 0.05,
      cache_write: 0.625,
    }),
  }),
  "anthropic:claude-haiku-4-5": Object.freeze({ input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 }),
  "anthropic:claude-haiku-4-5-20251001": Object.freeze({ input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 }),
  "anthropic:claude-3-5-sonnet-20241022": Object.freeze({ input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }),
  "anthropic:claude-3-5-haiku-20241022": Object.freeze({ input: 0.8, output: 4, cache_read: 0.08, cache_write: 1 }),
  "openai:gpt-4o": Object.freeze({ input: 2.5, output: 10 }),
  "openai:gpt-4o-mini": Object.freeze({ input: 0.15, output: 0.6 }),
  "openai:gpt-5": Object.freeze({ input: 5, output: 20 }),
  "openai:gpt-5.2": Object.freeze({ input: 1.25, output: 10 }),
  "openai:gpt-5.5": Object.freeze({ input: 4, output: 16 }),
  "openai:gpt-5.6": Object.freeze({ input: 5, output: 30 }),
  "openai:gpt-5.6-sol": Object.freeze({ input: 5, output: 30 }),
  "openai:gpt-5.6-terra": Object.freeze({ input: 2.5, output: 15 }),
  "openai:gpt-5.6-luna": Object.freeze({ input: 0.2, output: 1.2 }),
  "openai:gpt-6.1-sol": Object.freeze({ input: 2, output: 10 }),
  "openai:gpt-6.2-sol": Object.freeze({ input: 2, output: 10, cache_read: 0.1 }),
  "openai:gpt-6-astra": Object.freeze({ input: 10, output: 50, cache_read: 1 }),
  "openai:gpt-6.2-astra": Object.freeze({ input: 8, output: 40, cache_read: 0.4 }),
  "openai:gpt-6.3-astra": Object.freeze({ input: 8, output: 40, cache_read: 0.4 }),
  "openai:gpt-6.1-terra": Object.freeze({ input: 1, output: 5, cache_read: 0.05 }),
  "openai:gpt-6-luna": Object.freeze({ input: 0.1, output: 0.5, cache_read: 0.01 }),
  "google:gemini-1.5-pro": Object.freeze({ input: 1.25, output: 5 }),
  "google:gemini-2.0-flash": Object.freeze({ input: 0.1, output: 0.4 }),
  "google:gemini-2-flash": Object.freeze({ input: 0.1, output: 0.4 }),
  "google:gemini-2.5-flash": Object.freeze({ input: 0.3, output: 2.5 }),
  "google:gemini-2.5-flash-lite": Object.freeze({ input: 0.1, output: 0.4 }),
  "google:gemini-3.5-flash-lite": Object.freeze({ input: 0.3, output: 2.5 }),
  "google:gemini-3.8-flash": Object.freeze({ input: 0.75, output: 3.75, cache_read: 0.075 }),
  "google:gemini-4-hydrogen": Object.freeze({ input: 1.5, output: 7.5, cache_read: 0.075 }),
  "google:gemini-4-carbon": Object.freeze({ input: 4, output: 20, cache_read: 0.2 }),
  "google:gemini-4-argon": Object.freeze({ input: 4, output: 20, cache_read: 0.2 }),
  "google:gemini-4-neon": Object.freeze({ input: 3, output: 15, cache_read: 0.15 }),
  "together:meta-llama/Llama-3.3-70B-Instruct-Turbo": Object.freeze({ input: 0.88, output: 0.88 }),
  "deepseek:deepseek-chat": Object.freeze({ input: 0.14, output: 0.28 }),
  "deepseek:deepseek-flash": Object.freeze({ input: 0.3, output: 1.2, cache_read: 0.006 }),
  "deepseek:deepseek-v4-flash": Object.freeze({ input: 0.3, output: 1.2, cache_read: 0.006 }),
  "deepseek:deepseek-v4.1-flash-1017": Object.freeze({ input: 0.3, output: 1.2, cache_read: 0.006 }),
  "deepseek:deepseek-v4-pro": Object.freeze({ input: 1.32, output: 3.96, cache_read: 0.044 }),
  "xai:grok-4.7": Object.freeze({ input: 2, output: 6, cache_read: 0.5 }),
  "meta:muse-spark-1.3": Object.freeze({ input: 1.25, output: 4.25, cache_read: 0.15 }),
  "particle:particle-1": Object.freeze({ input: 0.25, output: 1 }),
  "particle:particle-ai/particle-1": Object.freeze({ input: 0.25, output: 1 }),
  "litellm:z-ai/glm-5.2": Object.freeze({ input: 1.4, output: 4.4 }),
  "openrouter:deepseek/deepseek-v4-flash-0731": Object.freeze({ input: 0.0152, output: 1.28 }),
  "openrouter:qwen/qwen3.7-flash": Object.freeze({ input: 0.03, output: 0.13 }),
  "openrouter:qwen/qwen3.6-plus": Object.freeze({ input: 0.325, output: 1.95 }),
});

const kFoldedPricing = (() => {
  const map = Object.create(null);
  for (const [k, v] of Object.entries(kCanonicalPricing)) {
    map[k.toLowerCase()] = v;
  }
  return map;
})();

const kBareDirectPricing = (() => {
  const map = Object.create(null);
  const ambiguous = new Set();
  for (const [k, v] of Object.entries(kCanonicalPricing)) {
    const colonIdx = k.indexOf(":");
    if (colonIdx === -1) continue;
    const provider = k.slice(0, colonIdx).toLowerCase();
    if (kRouterPricingProviders.has(provider)) continue;
    const tail = k.slice(colonIdx + 1).toLowerCase();
    if (!tail || tail.includes("/")) continue;
    if (tail in map) ambiguous.add(tail);
    else map[tail] = v;
  }
  for (const dup of ambiguous) delete map[dup];
  return map;
})();

const splitProviderModelId = (rawId) => {
  const trimmed = String(rawId || "").trim();
  if (!trimmed) return { provider: null, model: "" };
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    return {
      provider: trimmed.slice(0, colonIdx).trim(),
      model: trimmed.slice(colonIdx + 1).trim(),
    };
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    return {
      provider: trimmed.slice(0, slashIdx).trim(),
      model: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return { provider: null, model: trimmed };
};

const lookupCanonicalPricing = (provider, model) => {
  const rawModel = String(model || "").trim();
  const rawProvider = String(provider || "").trim();
  if (!rawModel) return undefined;
  if (kReservedKeys.has(rawModel) || kReservedKeys.has(rawProvider)) return undefined;

  const lowerProvider = rawProvider.toLowerCase();
  const lowerModel = rawModel.toLowerCase();
  const alreadyPrefixed =
    Boolean(lowerProvider) &&
    (lowerModel.startsWith(`${lowerProvider}:`) || lowerModel.startsWith(`${lowerProvider}/`));
  const combined = rawProvider && !alreadyPrefixed ? `${rawProvider}:${rawModel}` : rawModel;

  if (Object.hasOwn(kCanonicalPricing, combined)) {
    return kCanonicalPricing[combined];
  }
  const { provider: parsedProvider, model: parsedModel } = splitProviderModelId(combined);
  if (!parsedModel || parsedProvider === "") return undefined;
  if (kReservedKeys.has(parsedModel) || (parsedProvider && kReservedKeys.has(parsedProvider))) {
    return undefined;
  }
  if (parsedProvider !== null) {
    const key = `${parsedProvider}:${parsedModel}`;
    if (Object.hasOwn(kCanonicalPricing, key)) return kCanonicalPricing[key];
    return kFoldedPricing[combined.toLowerCase()] ?? kFoldedPricing[key.toLowerCase()];
  }
  const anthroKey = `anthropic:${parsedModel}`;
  if (Object.hasOwn(kCanonicalPricing, anthroKey)) return kCanonicalPricing[anthroKey];
  if (kFoldedPricing[anthroKey.toLowerCase()]) return kFoldedPricing[anthroKey.toLowerCase()];
  return kBareDirectPricing[parsedModel.toLowerCase()];
};

const priceAtPromptSize = (pricing, promptTokens) => {
  const tier = pricing?.long_prompt;
  if (
    !tier ||
    typeof promptTokens !== "number" ||
    !Number.isFinite(promptTokens) ||
    promptTokens <= tier.threshold_tokens
  ) {
    if (!tier) return pricing;
    const { long_prompt: _omit, ...base } = pricing;
    return base;
  }
  return {
    input: tier.input,
    output: tier.output,
    ...(tier.cache_read !== undefined ? { cache_read: tier.cache_read } : {}),
    ...(tier.cache_write !== undefined ? { cache_write: tier.cache_write } : {}),
  };
};

const roundUsd = (value) => Number(Number(value).toFixed(9));

const coerceTokenCount = (value) => {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const priceUsageEvent = (event = {}) => {
  const provider = event?.provider ?? "";
  const model = event?.model ?? "";
  const inputTokens = event?.inputTokens ?? event?.input_tokens ?? 0;
  const outputTokens = event?.outputTokens ?? event?.output_tokens ?? 0;
  const cacheReadTokens =
    event?.cacheReadTokens !== undefined ? event.cacheReadTokens : event?.cache_read_tokens ?? null;
  const cacheWriteTokens =
    event?.cacheWriteTokens !== undefined ? event.cacheWriteTokens : event?.cache_write_tokens ?? null;
  const normalizedProvider = String(provider || "").trim().toLowerCase();
  if (kFreeLocalProviders.has(normalizedProvider)) {
    return {
      pricing_version: kPricingVersion,
      pricing_status: "free",
      rates_per_mtok: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      input_cost_usd: 0,
      output_cost_usd: 0,
      cache_read_cost_usd: 0,
      cache_write_cost_usd: 0,
      cost_usd: 0,
    };
  }

  const row = lookupCanonicalPricing(provider, model);
  if (!row) {
    return {
      pricing_version: kPricingVersion,
      pricing_status: "unknown",
      rates_per_mtok: null,
      input_cost_usd: null,
      output_cost_usd: null,
      cache_read_cost_usd: null,
      cache_write_cost_usd: null,
      cost_usd: null,
    };
  }

  const inTok = coerceTokenCount(inputTokens);
  const outTok = coerceTokenCount(outputTokens);
  const crTok = coerceTokenCount(cacheReadTokens);
  const cwTok = coerceTokenCount(cacheWriteTokens);
  const promptTokens = inTok + crTok + cwTok;
  const effective = priceAtPromptSize(row, promptTokens);
  const effectiveCacheRead = effective.cache_read ?? effective.input;
  const effectiveCacheWrite = effective.cache_write ?? effective.input;

  const inputCostUsd = roundUsd((inTok * effective.input) / kTokensPerMillion);
  const outputCostUsd = roundUsd((outTok * effective.output) / kTokensPerMillion);
  const cacheReadCostUsd = roundUsd((crTok * effectiveCacheRead) / kTokensPerMillion);
  const cacheWriteCostUsd = roundUsd((cwTok * effectiveCacheWrite) / kTokensPerMillion);
  const costUsd = roundUsd(inputCostUsd + outputCostUsd + cacheReadCostUsd + cacheWriteCostUsd);

  return {
    pricing_version: kPricingVersion,
    pricing_status: "priced",
    rates_per_mtok: {
      input: effective.input,
      output: effective.output,
      cache_read: effectiveCacheRead,
      cache_write: effectiveCacheWrite,
    },
    input_cost_usd: inputCostUsd,
    output_cost_usd: outputCostUsd,
    cache_read_cost_usd: cacheReadCostUsd,
    cache_write_cost_usd: cacheWriteCostUsd,
    cost_usd: costUsd,
  };
};

const aggregateEventCosts = (items = []) => {
  let knownCostUsd = 0;
  let unknownCostEvents = 0;
  let unknownCostTokens = 0;

  for (const item of items) {
    const priced = item.pricing ?? priceUsageEvent(item);
    if (priced.pricing_status === "unknown" || priced.cost_usd === null) {
      unknownCostEvents += 1;
      const total =
        coerceTokenCount(item.totalTokens ?? item.total_tokens) ||
        coerceTokenCount(item.inputTokens ?? item.input_tokens) +
          coerceTokenCount(item.outputTokens ?? item.output_tokens) +
          coerceTokenCount(item.cacheReadTokens ?? item.cache_read_tokens) +
          coerceTokenCount(item.cacheWriteTokens ?? item.cache_write_tokens);
      unknownCostTokens += total;
    } else {
      knownCostUsd = roundUsd(knownCostUsd + priced.cost_usd);
    }
  }

  return {
    pricing_version: kPricingVersion,
    known_cost_usd: knownCostUsd,
    cost_usd: unknownCostEvents > 0 ? null : knownCostUsd,
    unknown_cost_events: unknownCostEvents,
    unknown_cost_tokens: unknownCostTokens,
    has_unknown_pricing: unknownCostEvents > 0,
  };
};

module.exports = {
  kContractVersion,
  kPricingVersion,
  kFreeLocalProviders,
  kRouterPricingProviders,
  kCanonicalPricing,
  splitProviderModelId,
  lookupCanonicalPricing,
  priceAtPromptSize,
  priceUsageEvent,
  aggregateEventCosts,
};
