// Model capability and thinking-tier metadata comes from the public models.dev
// catalog mirrored at models.opencode.ai. The live AgentRouter model list still
// decides what an account can use; this catalog only fills in metadata for
// those live model IDs. Fields the catalog does not publish stay unset.
export const MODELS_DEV_SOURCES = {
  models: "https://models.opencode.ai/models.json",
  reasoning: "https://models.opencode.ai/api.json",
};

// models.json can list the same bare model ID under several providers. Prefer
// the provider that publishes the model itself, matching magpie-uniontech.
const PROVIDER_PRIORITY = [
  "deepseek", "zhipuai", "moonshotai", "minimax", "alibaba",
  "openai", "anthropic", "google", "xai", "mistral",
];
const MODELS_DEV_TIMEOUT_MS = 15_000;
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV_FAIL_TTL_MS = 10 * 60 * 1000;

function providerRank(provider) {
  const rank = PROVIDER_PRIORITY.indexOf(provider);
  return rank === -1 ? PROVIDER_PRIORITY.length : rank;
}

export function buildModelCatalog(models, providers) {
  const catalog = new Map();
  const ranks = new Map();
  if (!models || typeof models !== "object") return catalog;
  for (const [key, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") continue;
    const slash = key.indexOf("/");
    if (slash < 1) continue;
    const provider = key.slice(0, slash);
    const id = key.slice(slash + 1);
    if (!id) continue;
    const modelID = id.toLowerCase();
    const rank = providerRank(provider);
    const previousRank = ranks.get(modelID);
    if (previousRank !== undefined && previousRank <= rank) continue;
    ranks.set(modelID, rank);
    const fields = { ...entry };
    delete fields.id;
    const reasoningOptions = providers?.[provider]?.models?.[id]?.reasoning_options;
    catalog.set(modelID, {
      ...fields,
      ...(Array.isArray(reasoningOptions) && reasoningOptions.length
        ? { reasoning_options: reasoningOptions }
        : {}),
    });
  }
  return catalog;
}

async function fetchJSON(url, fetchImpl, signal) {
  const timeout = AbortSignal.timeout(MODELS_DEV_TIMEOUT_MS);
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

function modelsFromProviders(providers) {
  const models = {};
  for (const [provider, entry] of Object.entries(providers ?? {})) {
    for (const [id, model] of Object.entries(entry?.models ?? {})) {
      if (model && typeof model === "object") models[`${provider}/${id}`] = model;
    }
  }
  return models;
}

export function createModelCatalogLoader() {
  let catalog = new Map();
  let fetchedAt = 0;
  let failedAt = 0;
  let inflight;

  async function load({ signal, fetchImpl = globalThis.fetch, force = false } = {}) {
    const now = Date.now();
    if (!force && fetchedAt && now - fetchedAt < MODELS_DEV_TTL_MS) return catalog;
    if (!force && failedAt && now - failedAt < MODELS_DEV_FAIL_TTL_MS) return catalog;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const [modelsResult, providersResult] = await Promise.allSettled([
          fetchJSON(MODELS_DEV_SOURCES.models, fetchImpl, signal),
          fetchJSON(MODELS_DEV_SOURCES.reasoning, fetchImpl, signal),
        ]);
        const providers = providersResult.status === "fulfilled" ? providersResult.value : undefined;
        const models = modelsResult.status === "fulfilled" ? modelsResult.value : modelsFromProviders(providers);
        const loaded = buildModelCatalog(models, providers);
        if (!loaded.size) throw new Error("models.dev catalog is empty");
        catalog = loaded;
        fetchedAt = Date.now();
        failedAt = 0;
        return catalog;
      } catch {
        failedAt = Date.now();
        return catalog;
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  }

  return { load, current: () => catalog };
}

// Last successful public pricing snapshot is a safe pre-login fallback. A
// signed-in account's /v1/models list always decides what it actually serves.
export const PRICING_FALLBACK = [
  { model_name: "gpt-6.2-astra", name: "GPT-6.2 Astra", supported_endpoint_types: ["openai"] },
  { model_name: "gpt-6.2-sol", name: "GPT-6.2 Sol", supported_endpoint_types: ["openai"] },
];

export function enrichModel(model, pricing = {}, catalog = new Map()) {
  const id = String(model?.id ?? model?.name ?? model?.model_name ?? pricing?.model_name ?? "");
  if (!id) return null;
  const meta = catalog instanceof Map ? catalog.get(id.toLowerCase()) ?? {} : catalog?.[id] ?? {};
  const result = { ...meta, name: model?.name ?? model?.display_name ?? meta.name ?? id };
  const context = Number(model?.context_length ?? model?.context_window ?? model?.limit?.context);
  const input = Number(model?.max_input_tokens ?? model?.limit?.input);
  const output = Number(model?.max_output_tokens ?? model?.max_tokens ?? model?.limit?.output);
  const liveLimit = {
    ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
    ...(Number.isSafeInteger(input) && input > 0 ? { input } : {}),
    ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
  };
  if (Object.keys(liveLimit).length) result.limit = { ...(meta.limit ?? {}), ...liveLimit };
  if (Array.isArray(model?.supported_endpoint_types) && model.supported_endpoint_types.length) {
    result.endpoints = [...model.supported_endpoint_types];
  } else if (Array.isArray(pricing?.supported_endpoint_types) && pricing.supported_endpoint_types.length) {
    result.endpoints = [...pricing.supported_endpoint_types];
  }
  const reasoningOptions = model?.reasoning_options ?? meta.reasoning_options ?? [];
  const effort = reasoningOptions.find(x => x.type === "effort" && Array.isArray(x.values))?.values;
  if (effort?.length) result.variants = Object.fromEntries(effort.map(value => [value, {}]));
  const canonical = String(model?.canonical_model_id ?? meta.canonical_model_id ?? "");
  const endpointTypes = result.endpoints ?? [];
  // "openai" covers both Chat Completions and Responses in AgentRouter's
  // pricing data, so it alone cannot choose between their SDK packages.
  const endpointNpm = endpointTypes.length > 0 && !endpointTypes.includes("openai")
    && endpointTypes.includes("anthropic") ? "@ai-sdk/anthropic" : undefined;
  const defaultNpm = canonical.startsWith("openai/") || (!canonical && id.startsWith("gpt-")) ? "@ai-sdk/openai"
    : canonical.startsWith("anthropic/") ? "@ai-sdk/anthropic"
      : endpointNpm ?? meta.provider?.npm ?? "@ai-sdk/openai-compatible";
  const provider = model?.provider && typeof model.provider === "object" ? model.provider : meta.provider;
  result.provider = {
    npm: provider?.npm ?? defaultNpm,
    api: model?.api ?? provider?.api,
  };
  if (model?.description) result.description = model.description;
  if (model?.modalities) result.modalities = model.modalities;
  for (const name of ["reasoning", "tool_call", "attachment", "structured_output", "temperature"]) {
    if (typeof model?.[name] === "boolean") result[name] = model[name];
  }
  return result;
}
