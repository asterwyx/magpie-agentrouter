import { variantsFromReasoning } from "magpie-models-dev";

// Model capability and thinking-tier metadata comes from the shared models.dev
// catalog loader, which reads the mirror through the official
// @opencode-ai/models client. The live AgentRouter model list still decides what
// an account can use; this catalog only fills in metadata for those live model
// IDs. Fields the catalog does not publish stay unset.
export const MODELS_DEV_BASE_URL = "https://models.opencode.ai";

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
  const variants = variantsFromReasoning({
    ...meta,
    ...(Array.isArray(model?.reasoning_options)
      ? { reasoning_options: model.reasoning_options }
      : {}),
  });
  if (variants) result.variants = variants;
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
