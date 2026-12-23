import { Models } from "@opencode-ai/models";

// ===========================================================================
// Constants and configuration
// ===========================================================================

const SITES = {
  org: { name: "AgentRouter", api: "https://agentrouter.org", site: "https://agentrouter.org" },
  air: { name: "AgentRouter (ps.air-outer.com)", api: "https://ps.air-outer.com", site: "https://ps.air-outer.com" },
};

const PROVIDER = "agentrouter";
const ENDPOINT = SITES.org.api;

// AgentRouter requires Magpie's Codex CLI client preset for both model
// requests and model-key verification. Account endpoints use their own
// authentication headers and must not inherit this client identity.
export const CLIENT_HEADERS = {
  "User-Agent": "codex_cli_rs/0.167.0 (Mac OS 26.6.0; arm64) Apple_Terminal/455",
  originator: "codex_cli_rs",
  version: "0.167.0",
  Accept: "application/json",
};

// Model capability and thinking-tier metadata comes from the public models.dev
// catalog mirrored at models.opencode.ai. The live AgentRouter model list still
// decides what an account can use; this catalog only fills in metadata for
// those live model IDs. Fields the catalog does not publish stay unset.
export const MODELS_DEV_BASE_URL = "https://models.opencode.ai";

// The catalog can list the same bare model ID under several providers. Prefer
// the provider that publishes the model itself, matching magpie-uniontech.
const PROVIDER_PRIORITY = [
  "deepseek", "zhipuai", "moonshotai", "minimax", "alibaba",
  "openai", "anthropic", "google", "xai", "mistral",
];

// Last successful public pricing snapshot is a safe pre-login fallback. A
// signed-in account's /v1/models list always decides what it actually serves.
export const PRICING_FALLBACK = [
  { model_name: "gpt-6.2-astra", name: "GPT-6.2 Astra", supported_endpoint_types: ["openai"] },
  { model_name: "gpt-6.2-sol", name: "GPT-6.2 Sol", supported_endpoint_types: ["openai"] },
];

const TOKEN_NAME = "magpie";
const TOKEN_CREATE_BODY = {
  name: TOKEN_NAME,
  expired_time: -1,
  unlimited_quota: true,
  remain_quota: 0,
  model_limits_enabled: false,
  model_limits: "",
  allow_ips: "",
  group: "",
};

const CAPTCHA_REFUSAL = /(?:captcha|turnstile|验证码|人机验证|滑块|访问验证|aliyun_waf)/i;

const MODALITY_NAMES = ["text", "image", "audio", "video", "pdf"];

const PRELUDE_BYTES = 64 * 1024;
const PRELUDE_MS = 15_000;
const DEFAULT_RETRY_AFTER_SECONDS = 10;
const TOKEN_RATE_LIMIT = /exceeded\s+token\s+rate\s+limit/i;
const TRANSIENT_STATUSES = [429, 500, 502, 503, 504];
const TRANSIENT_CODES = ["rate_limit_exceeded", "server_error", "overloaded_error", "high_demand"];

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const CHECKIN_REWARD = /每日签到成功\s*[，,]\s*增加额度\s*[$＄]\s*(\d+(?:\.\d{1,2})?)\s*额度/;

const BALANCE_FALLBACK_ERRORS = new Set([
  "network", "upstream", "captcha", "invalid-response", "untrusted-site",
]);

// ===========================================================================
// General utilities
// ===========================================================================

function isAgentRouterProvider(id) {
  return id === PROVIDER || (typeof id === "string" && id.startsWith(`${PROVIDER}-`));
}

function meta(auth, name) {
  const flat = auth?.[name];
  if (flat !== undefined && flat !== null && String(flat).trim() !== "") return flat;
  return auth?.metadata?.[name];
}

function usableModelKey(value) {
  return typeof value === "string" && !!value.trim() &&
    !["agentrouter", "your_api_key"].includes(value.trim().toLowerCase()) &&
    !/[*…<>]|\.\.\.|\s/.test(value.trim());
}

const text = value => typeof value === "string" ? value.trim() : "";
const numericId = value => /^[1-9][0-9]*$/.test(String(value ?? "")) ? String(value) : "";
const required = value => text(value) && !/[\x00-\x1f\x7f]/.test(value) && value.length <= 4096;
const tokenValid = value => required(value) && !/\s/.test(text(value));

function modelKey(value) {
  const key = text(value);
  return key ? (key.startsWith("sk-") ? key : `sk-${key}`) : "";
}

// Compatibility helpers for existing endpoint/header metadata. Authentication
// headers are assigned by their own operation, never copied across purposes.
function parseHeaders(text) {
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim(), at = s.indexOf(":");
    if (!s || s.startsWith("#") || at < 1) continue;
    const name = s.slice(0, at).trim(), value = s.slice(at + 1).trim();
    if (name && value) out[name] = value;
  }
  return out;
}

function applyHeaders(h, extra) {
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null || v === "") h.delete(k);
    else h.set(k, String(v));
  }
  return h;
}

function modelHeaders(provider) {
  const out = {};
  for (const m of Object.values(provider?.models ?? {})) {
    if (m && typeof m.headers === "object" && m.headers) Object.assign(out, m.headers);
  }
  return out;
}

function headersOf(provider, auth) {
  const out = {
    ...modelHeaders(provider),
    ...parseHeaders(provider?.headers), ...parseHeaders(meta(auth, "headers")),
  };
  // The Codex preset is authoritative: custom metadata may add other
  // headers, but cannot replace or omit these four.
  for (const name of Object.keys(out)) {
    if (/^(authorization|proxy-authorization|cookie|new-api-user|x-api-key|user-agent|originator|version|accept)$/i.test(name)) {
      delete out[name];
    }
  }
  return Object.assign(out, CLIENT_HEADERS);
}

function isURLish(v) { return /^https?:\/\/\S+$/i.test(String(v ?? "").trim()); }

function apiBase(provider, auth) {
  const said = String(meta(auth, "endpoint") ?? provider?.endpoint ?? "").trim();
  if (isURLish(said)) {
    const root = said.replace(/\/+$/, "");
    return /\/v1$/i.test(root) ? root : `${root}/v1`;
  }
  const base = String(meta(auth, "apiBase") ?? "").trim();
  return base ? base.replace(/\/+$/, "") : `${ENDPOINT}/v1`;
}
function geminiBase(openAIBase) {
  const root = String(openAIBase ?? "").replace(/\/+$/, "");
  if (/\/v1beta$/i.test(root)) return root;
  const trimmed = root.replace(/\/v1$/i, "");
  return /\/v1beta$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
}

function siteBase(provider, auth) {
  // Existing metadata remains usable; new accounts keep an explicit trusted
  // site, with no fifth sign-in question. The plugin option site can be air.
  const said = String(meta(auth, "siteURL") ?? provider?.siteURL ?? "").trim();
  if (said) return said.replace(/\/+$/, "");
  return (SITES[meta(auth, "site") ?? provider?.site] ?? SITES.org).site;
}

function apiKey(auth) { return typeof auth?.key === "string" ? auth.key.trim() : ""; }

function cookiesOf(headers) {
  if (!headers) return "";
  const raw = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : headers.get("set-cookie");
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const cookies = [];
  for (const value of list) {
    for (const part of String(value).split(/,(?=\s*[^;=]+=)/)) {
      const pair = part.split(";", 1)[0].trim();
      if (pair) cookies.push(pair);
    }
  }
  return cookies.join("; ");
}

function sessionHeaders(cookie, userId, extra = {}) {
  return { Accept: "application/json", Cookie: cookie, "New-Api-User": userId, ...extra };
}

// ===========================================================================
// Model catalog and enrichment
// ===========================================================================

const catalogClient = Models.make({ baseUrl: MODELS_DEV_BASE_URL });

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

function variantsFromReasoning(meta) {
  const options = Array.isArray(meta?.reasoning_options) ? meta.reasoning_options : [];
  const effort = options.find(x => x?.type === "effort" && Array.isArray(x.values))?.values;
  if (!effort?.length) return undefined;
  const variants = {};
  for (const value of effort) {
    const level = typeof value === "string" ? value.trim() : "";
    if (level && level !== "default") variants[level] = { reasoningEffort: level };
  }
  return Object.keys(variants).length ? variants : undefined;
}

export function enrichModel(model, pricing = {}, catalog = new Map()) {
  // A display name is never the model ID when a machine ID is present; using
  // "GPT-6.2 Sol" here would bypass the gpt-* protocol default below.
  const id = String(model?.id ?? model?.model_name ?? model?.name ?? pricing?.model_name ?? "");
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
  // A model listed for Gemini's own API is spoken to there even when the
  // same price entry also lists chat completions: converting Gemini
  // requests to chat can make the upstream request fail.
  const endpointNpm = endpointTypes.includes("gemini") ? "@ai-sdk/google"
    : endpointTypes.length > 0 && !endpointTypes.includes("openai")
      && endpointTypes.includes("anthropic") ? "@ai-sdk/anthropic" : undefined;
  const defaultNpm = canonical.startsWith("openai/") || (!canonical && id.startsWith("gpt-")) ? "@ai-sdk/openai"
    : canonical.startsWith("anthropic/") ? "@ai-sdk/anthropic"
      : canonical.startsWith("google/") ? "@ai-sdk/google"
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

function modalityFlags(values) {
  if (!Array.isArray(values)) return undefined;
  return Object.fromEntries(MODALITY_NAMES.map(name => [name,
    values.some(value => typeof value === "string" && (value === name || value.startsWith(`${name}/`)))]));
}

function capabilityFlags(entry) {
  const modalities = entry?.modalities && typeof entry.modalities === "object" ? entry.modalities : {};
  const input = modalityFlags(modalities.input);
  const output = modalityFlags(modalities.output);
  const reasoning = typeof entry?.reasoning === "boolean" ? entry.reasoning : undefined;
  const toolcall = typeof entry?.tool_call === "boolean" ? entry.tool_call : undefined;
  const temperature = typeof entry?.temperature === "boolean" ? entry.temperature : undefined;
  const attachment = typeof entry?.attachment === "boolean" ? entry.attachment
    : input ? Object.entries(input).some(([kind, enabled]) => kind !== "text" && enabled) : undefined;
  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(toolcall !== undefined ? { toolcall } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

function modelsFrom(items, prices = new Map(),
  { openAIAPI = `${SITES.org.api}/v1`, anthropicAPI = SITES.org.site, catalog } = {}) {
  const geminiAPI = geminiBase(openAIAPI);
  const out = {};
  for (const item of items ?? []) {
    const id = String(item?.id ?? item?.model_name ?? "");
    if (!id) continue;
    const source = enrichModel({ ...item, id }, prices.get(id), catalog);
    if (!source) continue;
    const npm = source.provider?.npm ?? "@ai-sdk/openai-compatible";
    out[id] = {
      id,
      name: source.name ?? id,
      api: { id: item?.api_id ?? id,
        url: npm === "@ai-sdk/anthropic" ? anthropicAPI
          : npm === "@ai-sdk/google" ? geminiAPI : openAIAPI, npm },
      ...(source.description ? { description: source.description } : {}),
      ...(source.limit ? { limit: source.limit } : {}),
      capabilities: capabilityFlags(source),
      ...(source.variants ? { variants: source.variants } : {}),
      ...(typeof source.temperature === "boolean" ? { temperature: source.temperature } : {}),
      ...(source.release_date ? { release_date: source.release_date } : {}),
      ...(source.status ? { status: source.status } : {}),
    };
  }
  return out;
}

function declaredModels() {
  return Object.fromEntries(PRICING_FALLBACK.map(m => [m.model_name, enrichModel(m, {})]));
}

async function pricingOf(site, signal) {
  try {
    const res = await fetch(`${site}/api/pricing`, { headers: { Accept: "application/json" }, redirect: "manual", signal });
    if (!res.ok) return new Map();
    const json = await res.json();
    if (json?.success !== true || !Array.isArray(json.data)) return new Map();
    return new Map(json.data.filter(m => typeof m?.model_name === "string").map(m => [m.model_name, m]));
  } catch { return new Map(); }
}

async function catalogOf(signal) {
  try {
    const payload = await catalogClient.catalog({ signal });
    return buildModelCatalog(payload?.models, payload?.providers);
  } catch { return new Map(); }
}

async function modelsOf(provider, { auth } = {}) {
  const key = apiKey(auth);
  const site = siteBase(provider, auth);
  const api = apiBase(provider, auth);
  const customEndpoint = meta(auth, "endpoint") ?? provider?.endpoint;
  const anthropicAPI = isURLish(customEndpoint) ? api : site;
  const endpoints = { openAIAPI: api, anthropicAPI };
  const signal = AbortSignal.timeout(30_000);
  const pricesPromise = pricingOf(site, signal);
  const catalogPromise = catalogOf(signal);
  if (!usableModelKey(key)) {
    const [prices, catalog] = await Promise.all([pricesPromise, catalogPromise]);
    return modelsFrom(PRICING_FALLBACK, prices, { ...endpoints, catalog });
  }
  try {
    const [res, prices, catalog] = await Promise.all([
      fetch(`${api}/models`, {
        headers: { ...headersOf(provider, auth), Authorization: `Bearer ${key}` },
        redirect: "manual", signal,
      }),
      pricesPromise,
      catalogPromise,
    ]);
    // The account's own model list is authoritative. An empty or failed list
    // means no models are known for this account; never fill in fallback IDs.
    if (!res.ok) return {};
    const json = await res.json();
    if (!Array.isArray(json?.data)) return {};
    return modelsFrom(json.data, prices, { ...endpoints, catalog });
  } catch {
    return {};
  }
}

// ===========================================================================
// Account validation, login, and credential provisioning
// ===========================================================================

// Account operations are deliberately separate from model requests.
// Passwords only go to login; management tokens and model keys only go to
// their own endpoints. A login session is used only when a field is blank.

export const ACCOUNT_PROMPTS = [
  { type: "text", key: "username", message: "AgentRouter 账号",
    validate: value => required(value) ? undefined : "请输入有效的 AgentRouter 账号" },
  { type: "password", key: "password", message: "AgentRouter 密码（用于登录签到）",
    validate: value => required(value) ? undefined : "请输入有效的 AgentRouter 密码" },
  { type: "password", key: "apiKey",
    message: "API Key（可留空：自动查找或创建名为 magpie 的模型 Key）",
    validate: value => !text(value) ? undefined :
      tokenValid(value) && usableModelKey(value) ? undefined : "请输入完整的模型 API Key" },
  { type: "password", key: "accessToken",
    message: "系统访问令牌（可留空：自动读取或创建）",
    validate: value => !text(value) ? undefined : tokenValid(value) ? undefined : "请输入有效的系统访问令牌" },
];

async function requestJSON(url, init, signal, { allowEmptyData = false, allowStringData = false } = {}) {
  const deadline = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let target;
  try { target = new URL(url); } catch { return { ok: false, why: "untrusted-site" }; }
  const tokenPath = target.pathname === "/api/token/";
  const logPath = target.pathname === "/api/log/self" && target.search === "?p=1&page_size=20";
  const allowedPath = ["/api/user/login", "/api/user/self", "/api/user/token"].includes(target.pathname) || tokenPath ||
    /^\/api\/token\/[1-9][0-9]*\/key$/.test(target.pathname) || logPath;
  if (!Object.values(SITES).some(site => site.site === target.origin) || target.username || target.password ||
      !allowedPath || (target.search && !tokenPath && !logPath) || target.hash) {
    return { ok: false, why: "untrusted-site" };
  }
  try {
    if (signal?.aborted) return { ok: false, why: "cancelled" };
    const response = await fetch(url, {
      ...init, redirect: "manual",
      signal: combined,
    });
    const raw = await accountBody(response, combined);
    if (signal?.aborted) return { ok: false, why: "cancelled" };
    if (raw === null) return { ok: false, why: combined.aborted ? "network" : "invalid-response" };
    let data;
    try { data = JSON.parse(raw); } catch {
      return { ok: false, why: /^\s*</.test(raw) ? "captcha" : "invalid-response" };
    }
    // New API answers success:false both for a refused token and for a
    // site-side verification prompt. The message is only inspected locally,
    // never echoed, so a captcha refusal stays transient instead of looking
    // like a credential rejection.
    if (data?.success !== true && typeof data?.message === "string" && CAPTCHA_REFUSAL.test(data.message)) {
      return { ok: false, why: "captcha" };
    }
    if (!response.ok) return { ok: false, why: [401, 403].includes(response.status) ? "rejected" : "upstream" };
    if (data?.success !== true) {
      // Do not return upstream messages, which can echo submitted secrets.
      return { ok: false, why: data?.success === false ? "rejected" : "invalid-response" };
    }
    const value = data.data;
    const objectData = value !== null && typeof value === "object" && !Array.isArray(value);
    if (!(objectData || (allowEmptyData && (value === undefined || value === null)) ||
          (allowStringData && typeof value === "string"))) {
      return { ok: false, why: "invalid-response" };
    }
    return { ok: true, data: data.data ?? null, headers: response.headers };
  } catch {
    return { ok: false, why: signal?.aborted ? "cancelled" : "network" };
  }
}

// Account replies have no streaming consumer: bound and cancel our own read,
// rather than buffering an unbounded response or exposing its contents.
async function accountBody(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(new Error("account read stopped"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), stopped]);
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 64 * 1024) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch { return null; }
  finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
}

async function passwordLogin(base, auth, signal) {
  const username = meta(auth, "username");
  const password = meta(auth, "password");
  if (!required(username) || !required(password)) return { ok: false, why: "missing-password" };
  const result = await requestJSON(base + "/api/user/login", {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ username: text(username), password }),
  }, signal);
  if (!result.ok) return result;
  const id = numericId(result.data.id);
  if (!id) return { ok: false, why: result.data.require_2fa ? "verification" : "missing-id" };
  const expected = numericId(meta(auth, "userId"));
  if (expected && expected !== id) return { ok: false, why: "identity" };
  return { ok: true, userId: id, checkedIn: result.data.checked_in, cookies: cookiesOf(result.headers) };
}

async function sessionAccessToken(base, userId, cookie, signal) {
  if (!cookie) return { ok: false, why: "missing-session" };
  const result = await requestJSON(base + "/api/user/self", {
    headers: sessionHeaders(cookie, userId),
  }, signal);
  if (!result.ok) return result;
  const token = text(result.data.access_token);
  if (tokenValid(token)) return { ok: true, token };
  // The site creates the account's system access token on request. Only ask
  // when the account has none, because this replaces an existing token.
  const created = await requestJSON(base + "/api/user/token", {
    headers: sessionHeaders(cookie, userId),
  }, signal, { allowStringData: true });
  if (!created.ok) return created;
  const issued = text(created.data);
  if (!tokenValid(issued)) return { ok: false, why: "missing-token" };
  return { ok: true, token: issued };
}

async function listMagpieToken(base, cookie, userId, signal) {
  const result = await requestJSON(`${base}/api/token/?p=0`, {
    headers: sessionHeaders(cookie, userId),
  }, signal);
  if (!result.ok) return result;
  const items = Array.isArray(result.data?.items) ? result.data.items : null;
  if (!items) return { ok: false, why: "invalid-response" };
  const now = Math.floor(Date.now() / 1000);
  const token = items.find(item => item && Number(item.status) === 1 &&
    String(item.name ?? "").trim() === TOKEN_NAME &&
    (Number(item.expired_time) === -1 || Number(item.expired_time) === 0 || Number(item.expired_time) > now));
  return { ok: true, token: token ?? null };
}

async function fullTokenKey(base, token, cookie, userId, signal) {
  const listed = text(token?.key);
  if (listed && usableModelKey(listed)) return { ok: true, key: modelKey(listed) };
  const id = numericId(token?.id);
  if (!id) return { ok: false, why: "missing-key" };
  const result = await requestJSON(`${base}/api/token/${id}/key`, {
    method: "POST", headers: sessionHeaders(cookie, userId),
  }, signal);
  if (!result.ok) return result;
  const key = modelKey(result.data?.key);
  if (!usableModelKey(key)) return { ok: false, why: "missing-key" };
  return { ok: true, key };
}

async function magpieModelKey(base, cookie, userId, signal) {
  if (!cookie) return { ok: false, why: "missing-session" };
  const failure = result =>
    result.why === "cancelled" ||
    ["network", "upstream", "captcha", "invalid-response", "untrusted-site"].includes(result.why)
      ? result : { ok: false, why: "missing-key" };
  let listed = await listMagpieToken(base, cookie, userId, signal);
  if (!listed.ok) return failure(listed);
  if (!listed.token) {
    const created = await requestJSON(`${base}/api/token/`, {
      method: "POST",
      headers: sessionHeaders(cookie, userId, { "Content-Type": "application/json" }),
      body: JSON.stringify(TOKEN_CREATE_BODY),
    }, signal, { allowEmptyData: true });
    if (!created.ok) return failure(created);
    listed = await listMagpieToken(base, cookie, userId, signal);
    if (!listed.ok || !listed.token) return { ok: false, why: "missing-key" };
  }
  const full = await fullTokenKey(base, listed.token, cookie, userId, signal);
  return full.ok ? full : failure(full);
}

// Model keys are checked against the same account endpoint that later lists
// models. An empty list is valid: the key works and the account has no models.
async function verifyModelKey(base, key, signal) {
  const deadline = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
  try {
    if (signal?.aborted) return { ok: false, why: "cancelled" };
    const response = await fetch(`${base}/v1/models`, {
      headers: { ...CLIENT_HEADERS, Authorization: `Bearer ${key}` },
      redirect: "manual", signal: combined,
    });
    if (signal?.aborted) return { ok: false, why: "cancelled" };
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        const raw = await accountBody(response, combined);
        if (raw !== null) {
          try {
            const json = JSON.parse(raw);
            if (json?.error?.type === "unauthorized_client_error") return { ok: false, why: "rejected-client" };
          } catch { /* The status can also come from a plain text gateway. */ }
        }
        return { ok: false, why: "rejected-key" };
      }
      return { ok: false, why: "upstream" };
    }
    const raw = await accountBody(response, combined);
    if (signal?.aborted) return { ok: false, why: "cancelled" };
    if (raw === null) return { ok: false, why: combined.aborted ? "network" : "invalid-response" };
    let json;
    try { json = JSON.parse(raw); } catch { return { ok: false, why: "invalid-response" }; }
    if (!Array.isArray(json?.data)) return { ok: false, why: "invalid-response" };
    return { ok: true, models: json.data };
  } catch {
    return { ok: false, why: signal?.aborted ? "cancelled" : "network" };
  }
}

// Every error text carries one phrase from Magpie's passing pattern
// (internal/provider/quota_last.go), so keepLast can reuse the last saved
// reading, followed by the real reason. Account and balance operations keep
// separate tables so their wording can evolve independently; only the error
// codes are shared.
//
// Account failures use a Map of records: one code, one phrase, one reason.
export const accountErrorReason = new Map([
  ["missing-password", { phrase: "service unavailable", reason: "缺少账号或密码，请重新填写登录信息" }],
  ["missing-token", { phrase: "service unavailable", reason: "无法读取或创建系统访问令牌，请填写或稍后重试" }],
  ["missing-key", { phrase: "service unavailable", reason: "无法自动获取或创建名为 magpie 的模型 API Key，请填写 API Key 或稍后重试" }],
  ["missing-session", { phrase: "service unavailable", reason: "登录会话不可用，无法自动获取 API Key 或系统访问令牌，请重试或填写对应字段" }],
  ["missing-id", { phrase: "service unavailable", reason: "登录响应缺少用户 ID，不能确认账号身份" }],
  ["missing-quota", { phrase: "service unavailable", reason: "系统访问令牌的余额接口没有返回有效额度字段" }],
  ["verification", { phrase: "service unavailable", reason: "站点要求二次验证，插件不会打开浏览器或绕过验证" }],
  ["identity", { phrase: "service unavailable", reason: "凭据对应的账号不一致，请核对账号与系统访问令牌" }],
  ["rejected", { phrase: "service unavailable", reason: "站点拒绝了凭据，请核对账号密码或填写的系统访问令牌" }],
  ["rejected-client", { phrase: "service unavailable", reason: "站点拒绝了客户端请求标识，请稍后重试" }],
  ["rejected-key", { phrase: "service unavailable", reason: "站点拒绝了 API Key，请核对填写的模型 API Key" }],
  ["captcha", { phrase: "service unavailable", reason: "接口被站点验证码拦截，插件不会打开浏览器或绕过验证码" }],
  ["cancelled", { phrase: "service unavailable", reason: "操作已取消" }],
  ["network", { phrase: "timeout", reason: "网络请求失败或超时" }],
  ["upstream", { phrase: "service unavailable", reason: "站点暂时不可用" }],
  ["invalid-response", { phrase: "service unavailable", reason: "站点返回格式无法确认" }],
  ["untrusted-site", { phrase: "service unavailable", reason: "账号凭据只能发送到 AgentRouter 国际站或国内站" }],
]);

const UNKNOWN_ACCOUNT_REASON = Object.freeze({ phrase: "service unavailable", reason: "站点响应异常" });

export function accountError(why, operation) {
  const { phrase, reason } = accountErrorReason.get(why) ?? UNKNOWN_ACCOUNT_REASON;
  return `AgentRouter：${operation}失败（${phrase}；${reason}）`;
}

async function authorizeAccount(inputs, site = "org", signal) {
  if (inputs?.site && !["org", "air"].includes(inputs.site)) {
    return { type: "failed", error: "请选择 AgentRouter 国际站或国内站。" };
  }
  for (const prompt of ACCOUNT_PROMPTS) {
    const error = prompt.validate(inputs?.[prompt.key]);
    if (error) return { type: "failed", error };
  }
  const username = text(inputs.username);
  const password = inputs.password;
  const providedKey = text(inputs.apiKey);
  const providedToken = text(inputs.accessToken);
  if (providedKey && providedToken && providedKey === providedToken) {
    return { type: "failed", error: "API Key 与系统访问令牌用途不同，不能填写为同一个值。" };
  }
  const selected = site === "air" || inputs?.site === "air" ? "air" : "org";
  const base = SITES[selected].site;
  const login = await passwordLogin(base, { metadata: { username, password } }, signal);
  if (!login.ok) return { type: "failed", error: accountError(login.why, "登录") };

  let accessToken = providedToken;
  if (!accessToken) {
    const derived = await sessionAccessToken(base, login.userId, login.cookies, signal);
    if (!derived.ok) return { type: "failed", error: accountError(derived.why, "自动读取系统访问令牌") };
    accessToken = derived.token;
  }

  let key = providedKey;
  if (!key) {
    const derived = await magpieModelKey(base, login.cookies, login.userId, signal);
    if (!derived.ok) return { type: "failed", error: accountError(derived.why, "自动获取模型 API Key") };
    key = derived.key;
  }

  const metadata = { site: selected, username, password, accessToken, userId: login.userId,
    ...(selected === "air" ? { apiBase: `${SITES.air.api}/v1` } : {}) };
  // Check the token against the login identity without re-logging in.
  // Prefer the selected site and fall back to the other trusted site only
  // when that site is unavailable.
  const primary = SITES[selected].site;
  const alternate = selected === "air" ? SITES.org.site : SITES.air.site;
  const balance = await tokenBalanceWithFallback(primary, alternate, { metadata }, signal);
  if (!balance.ok && balance.why !== "missing-quota") {
    return { type: "failed", error: accountError(balance.why, "系统访问令牌验证") };
  }
  const models = await verifyModelKey(base, key, signal);
  if (!models.ok) return { type: "failed", error: accountError(models.why, "模型 API Key 验证") };
  return { type: "success", key, metadata };
}

// ===========================================================================
// Balance and check-in
// ===========================================================================

async function tokenBalance(base, auth, signal) {
  const token = text(meta(auth, "accessToken"));
  const id = numericId(meta(auth, "userId"));
  if (!tokenValid(token) || !id) return { ok: false, why: "missing-token" };
  const result = await requestJSON(base + "/api/user/self", {
    headers: { Accept: "application/json", Authorization: token, "New-Api-User": id },
  }, signal);
  if (!result.ok) return result;
  if (String(result.data.id ?? "") !== id) return { ok: false, why: "identity" };
  const number = v => (typeof v === "number" || typeof v === "string" && v.trim()) ? Number(v) : NaN;
  const quota = number(result.data.quota), used = number(result.data.used_quota);
  if (![quota, used, quota + used].every(Number.isFinite) || quota < 0 || used < 0) {
    return { ok: false, why: "missing-quota" };
  }
  return { ok: true, balance: { quota, used, total: quota + used, name: result.data.username || "" } };
}

// Balance prefers the account's selected site. Only a site-side failure
// falls back to the other trusted AgentRouter site with the same token;
// credential rejection and identity mismatch stay on the site that answered.
async function tokenBalanceWithFallback(primary, alternate, auth, signal) {
  const first = await tokenBalance(primary, auth, signal);
  if (first.ok || signal?.aborted || primary === alternate || !BALANCE_FALLBACK_ERRORS.has(first.why)) return first;
  const second = await tokenBalance(alternate, auth, signal);
  if (second.ok || second.why === "cancelled") return second;
  // The alternate site is only a fallback: a credential-side failure there
  // (the token belongs to the selected site, or names another account) says
  // nothing about the selected site's token. Keep the selected site's
  // transient failure so Magpie's keepLast can reuse the saved balance.
  return BALANCE_FALLBACK_ERRORS.has(second.why) ? second : first;
}

// Balance failures use a frozen plain object of [phrase, reason] tuples. It is
// deliberately a different shape from the account table above.
export const balanceErrorReason = Object.freeze({
  network: ["timeout", "网络请求失败或超时"],
  upstream: ["service unavailable", "站点暂时不可用"],
  captcha: ["service unavailable", "接口被站点验证码拦截，插件不会打开浏览器或绕过验证码"],
  "invalid-response": ["service unavailable", "站点返回格式无法确认"],
  "untrusted-site": ["service unavailable", "账号凭据只能发送到 AgentRouter 国际站或国内站"],
  "missing-quota": ["service unavailable", "系统访问令牌的余额接口没有返回有效额度字段"],
  "missing-token": ["service unavailable", "缺少系统访问令牌或用户 ID"],
  "missing-id": ["service unavailable", "缺少用户 ID，无法确认账号身份"],
  "missing-password": ["service unavailable", "缺少账号或密码，无法登录查询余额"],
  "missing-key": ["service unavailable", "缺少模型 API Key，无法查询余额"],
  "missing-session": ["service unavailable", "登录会话不可用，无法自动读取系统访问令牌"],
  verification: ["service unavailable", "站点要求二次验证，无法查询余额"],
  identity: ["service unavailable", "凭据对应的账号不一致，请核对账号与系统访问令牌"],
  rejected: ["service unavailable", "站点拒绝了凭据，请核对账号密码或填写的系统访问令牌"],
  "rejected-client": ["service unavailable", "站点拒绝了客户端请求标识，请稍后重试"],
  "rejected-key": ["service unavailable", "站点拒绝了模型 API Key，请核对填写的模型 API Key"],
  cancelled: ["service unavailable", "操作已取消"],
});

const UNKNOWN_BALANCE_REASON = Object.freeze(["service unavailable", "站点响应异常"]);

export function balanceError(why) {
  const [phrase, reason] = balanceErrorReason[why] ?? UNKNOWN_BALANCE_REASON;
  return `AgentRouter：余额查询失败（${phrase}；${reason}）；本次未能读取最新余额。未使用密码或 API Key 回退查询。`;
}

function beijingDay(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15 - BEIJING_OFFSET_MS) return "";
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function logTimestamp(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return NaN;
  return number < 1e12 ? number * 1000 : number;
}

function checkinReward(content) {
  if (typeof content !== "string") return undefined;
  const match = CHECKIN_REWARD.exec(content);
  if (!match) return undefined;
  const credit = Number(match[1]);
  return Number.isFinite(credit) && credit > 0 ? credit : undefined;
}

async function checkinCredit(base, login, signal, now = Date.now()) {
  if (!login.cookies || !numericId(login.userId)) return undefined;
  const result = await requestJSON(`${base}/api/log/self?p=1&page_size=20`, {
    headers: sessionHeaders(login.cookies, login.userId),
  }, signal);
  if (!result.ok) return undefined;
  const items = Array.isArray(result.data?.items) ? result.data.items : [];
  const today = beijingDay(now);
  const records = items.filter(item => {
    if (!item || Number(item.type) !== 4) return false;
    const at = logTimestamp(item.created_at);
    return Number.isFinite(at) && beijingDay(at) === today;
  });
  if (!records.length) return undefined;
  const latest = records.reduce((current, item) =>
    logTimestamp(item.created_at) > logTimestamp(current.created_at) ? item : current);
  return checkinReward(latest.content);
}

async function passwordCheckin(base, auth, signal) {
  if (!numericId(meta(auth, "userId"))) {
    return { outcome: "ineligible", message: accountError("missing-id", "签到") };
  }
  const result = await passwordLogin(base, auth, signal);
  if (!result.ok) {
    const ineligible = ["missing-password", "missing-id", "rejected", "identity", "verification"].includes(result.why);
    return { outcome: result.why === "captcha" ? "captcha" : ineligible ? "ineligible" : "failed",
      message: accountError(result.why, "签到"),
      ...(result.why === "rejected" ? { signIn: "expired" } : {}) };
  }
  const credit = result.checkedIn === true || result.checkedIn === false
    ? await checkinCredit(base, result, signal)
    : undefined;
  if (result.checkedIn === true) return { outcome: "claimed",
    message: "AgentRouter：登录成功，站点报告 checked_in=true（已签到）" +
      (credit === undefined ? "；新增额度和金额以站点账单为准" : `，新增额度 $${credit.toFixed(2)}`),
    ...(credit === undefined ? {} : { credit }) };
  if (result.checkedIn === false) return { outcome: "done",
    message: "AgentRouter：登录成功，本次未新增签到额度（checked_in=false）" +
      (credit === undefined ? "" : `，今日签到额度 $${credit.toFixed(2)}`),
    ...(credit === undefined ? {} : { credit }) };
  return { outcome: "failed", message: "AgentRouter：登录成功但没有有效签到标记，无法确认额度发放" };
}

async function usageOf(getAuth, provider, context) {
  const auth = await getAuth();
  if (!auth) return { windows: [] };
  // Balance prefers the site selected for model roots and falls back to the
  // other trusted AgentRouter site when that site is unavailable.
  const primary = siteBase(provider, auth);
  const alternate = primary === SITES.air.site ? SITES.org.site : SITES.air.site;
  const result = await tokenBalanceWithFallback(primary, alternate, auth, context?.signal);
  if (!result.ok) return {
    error: balanceError(result.why),
    windows: [], ...(result.why === "rejected" || result.why === "identity" ? { signIn: "expired" } : {}),
  };
  const bal = result.balance;
  const rateValue = Number(provider?.quotaPerUnit ?? 500000);
  const rate = Number.isFinite(rateValue) && rateValue > 0 ? rateValue : 500000;
  const dollars = n => Math.round(n / rate * 100) / 100;
  const left = dollars(bal.quota), spent = dollars(bal.used), whole = dollars(bal.total);
  const used = bal.total > 0 ? Math.min(100, Math.max(0, bal.used / bal.total * 100)) : 0;
  return {
    plan: bal.name || undefined, balance: `$${left.toFixed(2)}`,
    windows: [{ name: "Balance", used: Math.round(used * 10) / 10,
      remaining: Math.round((100 - used) * 10) / 10, amount: spent, limit: whole, unit: "usd",
      display: `$${left.toFixed(2)} / $${whole.toFixed(2)}` }],
  };
}

async function checkinOf(getAuth, provider, context) {
  const auth = await getAuth();
  if (!auth) return { outcome: "ineligible", message: "AgentRouter：尚未配置账号" };
  return passwordCheckin(siteBase(provider, auth), auth, context?.signal);
}

// ===========================================================================
// Response diagnosis and stream handling
// ===========================================================================

// Inspect a clone without consuming the caller's Request or Response. A null
// result means inspection was inconclusive; callers must preserve the original.
export async function readCloneText(source, { maxBytes, timeoutMs, signal }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || signal?.aborted) return null;
  let reader, timer, abort;
  try {
    reader = source.clone().body?.getReader();
    if (!reader) return null;
    const stopped = new Promise((_, reject) => {
      abort = () => reject(new Error("Body inspection stopped"));
      timer = setTimeout(abort, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0, text = "";
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), stopped]);
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch { return null; }
  finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
    // Tee cancellation can wait for the original consumer. Never await it.
    if (reader) void reader.cancel().catch(() => {});
  }
}

// Some relays commit HTTP 200 before they know whether a model can answer.
// Inspect only the bounded SSE prelude, before any answer or tool call escapes.
// Success (including its original bytes), unknown events, and late failures pass
// through. Never retry here: magpie owns routing, the caller owns cancellation.
const messageText = value => typeof value.message === "string" && value.message
  ? value.message : typeof value.msg === "string" ? value.msg : "";
const numericCode = value => typeof value === "number" ? value
  : typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : null;

function hasNestedError(value) {
  return value != null && typeof value === "object" && !Array.isArray(value) &&
    ("error" in value || (value.response != null && typeof value.response === "object" && "error" in value.response));
}

function hasErrorDetail(value) {
  return value != null && (messageText(value).trim().length > 0 || value.code === "content-blocked" ||
    [value.status, value.status_code, value.code].some(code => TRANSIENT_STATUSES.includes(numericCode(code))) ||
    [value.code, value.type].some(code => TRANSIENT_CODES.includes(code)));
}

function inheritErrorStatus(ancestor, detail) {
  if (!hasErrorDetail(detail)) return null;
  const status = Object.fromEntries(["status", "status_code", "code"]
    .filter(key => TRANSIENT_STATUSES.includes(numericCode(ancestor[key])))
    .map(key => [key, ancestor[key]]));
  return { ...status, ...detail };
}

function errorDetail(value, depth = 0) {
  if (depth > 4 || value == null) return null;
  if (typeof value === "string") {
    try { return errorDetail(JSON.parse(value), depth + 1); }
    catch { return { message: value }; }
  }
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const message = messageText(value);
  const detail = message ? { ...value, message } : value;
  if (hasNestedError(value)) {
    const nested = errorDetail(value.error ?? value.response?.error, depth + 1);
    return inheritErrorStatus(value, nested);
  }
  if (!message) return detail;
  let encoded;
  try { encoded = JSON.parse(message); } catch { return detail; }
  const nested = errorDetail(encoded, depth + 1);
  // Exhaustion or an invalid encoded detail is not permission to use a partial parent.
  return inheritErrorStatus(value, nested);
}

// Fetch exposes decoded bytes, and every rewritten body has a different length.
function decodedHeaders(original) {
  const h = new Headers(original);
  for (const k of ["content-length", "content-encoding", "transfer-encoding", "etag", "content-md5", "digest"]) h.delete(k);
  return h;
}

function changedHeaders(original) {
  const h = decodedHeaders(original);
  h.set("content-type", "application/json");
  return h;
}

function retrySeconds(value) {
  const seconds = typeof value === "string" && /^[0-9]+$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
}

function rateLimitHeaders(original, retryAfterSeconds) {
  const headers = changedHeaders(original);
  // Explicit upstream waits take precedence, including millisecond hints.
  if (!["retry-after", "retry-after-ms", "x-ms-retry-after-ms"].some(name => headers.has(name))) {
    headers.set("retry-after", String(retryAfterSeconds));
  }
  return headers;
}

function isBusinessError(e, depth = 0) {
  if (depth > 4 || e == null) return false;
  if (typeof e === "string") {
    try { return isBusinessError(JSON.parse(e), depth + 1); }
    catch { return isBusinessError({ message: e }, depth + 1); }
  }
  if (typeof e !== "object" || Array.isArray(e)) return false;
  if (isBusinessError(e.error ?? e.response?.error, depth + 1)) return true;
  const message = messageText(e);
  if (message) {
    try { if (isBusinessError(JSON.parse(message), depth + 1)) return true; } catch {}
  }
  if ([e.status, e.status_code, e.code].some(value => [401, 402, 403].includes(numericCode(value)))) return true;
  const tags = [e.code, e.type].filter(value => typeof value === "string").join(" ");
  if (/auth|permission|forbidden|invalid_api_key|quota|balance|billing|payment|content[-_]?(policy|filter|blocked)|moderation|safety/i.test(tags)) return true;
  return /invalid.{0,12}api.?key|unauthenticated|unauthorized|authentication|permission denied|forbidden|quota|balance|billing|payment required|content policy|content filter/i.test(message);
}

function transientFailureResponse(e, originalHeaders, retryAfterSeconds) {
  const numericStatus = [e.status, e.status_code, e.code].map(numericCode).find(value =>
    TRANSIENT_STATUSES.includes(value));
  const code = [e.code, e.type].find(value =>
    TRANSIENT_CODES.includes(value));
  const rateLimited = numericStatus === 429 || code === "rate_limit_exceeded";
  const busy = code === "overloaded_error" || code === "high_demand" ||
    /currently experiencing high demand/i.test(e.message ?? "");
  const status = numericStatus ?? (rateLimited ? 429 : busy ? 503 : code === "server_error" ? 500 : null);
  if (!status) return null;
  return new Response(JSON.stringify({ error: {
    code: e.code ?? status,
    type: rateLimited ? "agent_router_upstream_rate_limit" : busy ? "agent_router_upstream_busy" : "agent_router_upstream_error",
    message: rateLimited
      ? "AgentRouter 上游报告了速率限制。请按 Retry-After 或上游等待提示重试；插件未自动重试。"
      : busy ? "AgentRouter 上游当前繁忙。请稍后再试；插件未自动重试。"
        : "AgentRouter 上游报告了暂时性服务错误。请稍后再试；插件未自动重试。",
    upstream: typeof e.message === "string" ? e.message : "",
  } }), { status, headers: status === 429 ? rateLimitHeaders(originalHeaders, retryAfterSeconds) : changedHeaders(originalHeaders) });
}

function failureResponse(value, originalHeaders, retryAfterSeconds) {
  const e = hasNestedError(value)
    ? inheritErrorStatus(value, errorDetail(value.error ?? value.response?.error, 1))
    : errorDetail(value);
  if (!e) return null;
  const message = typeof e.message === "string" ? e.message : "";
  const blocked = e.code === "content-blocked";
  const foreignItem = /requested item was created under a different[^.]{0,100}OpenAI resource/i.test(message);
  if (!blocked && !foreignItem && (isBusinessError(value) || isBusinessError(e))) return null;
  const capped = !blocked && !foreignItem && TOKEN_RATE_LIMIT.test(message);
  if (!capped && !blocked && !foreignItem) return transientFailureResponse(e, originalHeaders, retryAfterSeconds);
  const headers = capped ? rateLimitHeaders(originalHeaders, retryAfterSeconds) : changedHeaders(originalHeaders);
  const wait = headers.get("retry-after");
  const waitHint = /^[0-9]+$/.test(wait ?? "") ? `${wait} 秒后再试` : "按上游等待提示重试";
  const model = /requests to (\S+) for \S+/i.exec(message)?.[1];
  const id = /request id:\s*([A-Za-z0-9]+)/i.exec(message)?.[1];
  const trace = /trace_id[=:]([A-Za-z0-9_-]{1,128})/.exec(message)?.[1];
  const note = capped
    ? `AgentRouter${model ? ` 的 ${model}` : ""} 达到了上游 token 速率上限。请${waitHint}，不保证届时已恢复。不要立即重发同一请求。`
    : foreignItem
      ? `AgentRouter 的 Responses 历史条目属于另一个 OpenAI 资源${trace ? ` [trace_id=${trace}]` : ""}。请由客户端重发完整历史（store:false），或固定到创建该条目的同一上游资源；仅有 previous_response_id / item_reference 或不兼容的加密状态时，插件不能无损恢复。未自动重试。`
      : `AgentRouter 的内容过滤器拒绝了这段请求内容${id ? ` (request id: ${id})` : ""}。请改写被拒的部分，或改用其他服务商。`;
  return new Response(JSON.stringify({ error: {
    code: e.code ?? (capped ? "token_rate_limit" : foreignItem ? "resource_mismatch" : "content-blocked"),
    message: note,
    type: capped ? "agent_router_token_rate_limit" : foreignItem ? "agent_router_resource_mismatch" : "agent_router_content_blocked",
    upstream: message,
  } }), { status: capped ? 429 : 400, headers });
}

function emptyResponse(headers) {
  return new Response(JSON.stringify({ error: {
    code: "empty_response",
    type: "agent_router_empty_response",
    message: "AgentRouter 返回了空的完成事件（没有输出且用量为零），本次没有得到有效回答。",
  } }), { status: 502, headers: changedHeaders(headers) });
}

function hasArrayOutput(value) {
  return value !== undefined && (!Array.isArray(value) || value.length > 0);
}

function hasStringOutput(value) {
  return value !== undefined && (typeof value !== "string" || value.length > 0);
}

function hasPartOutput(part) {
  if (!part || typeof part !== "object") return true;
  if (!["output_text", "summary_text", "refusal"].includes(part.type)) return true;
  if (Object.keys(part).some(key => !["type", "text", "refusal", "annotations", "logprobs"].includes(key))) return true;
  return hasStringOutput(part.text) || hasStringOutput(part.refusal) ||
    hasArrayOutput(part.annotations) || hasArrayOutput(part.logprobs);
}

function hasOutput(item) {
  if (!item || typeof item !== "object") return true;
  if (item.type !== "message" && item.type !== "reasoning") return true;
  if (Object.keys(item).some(key => !["type", "id", "role", "status", "content", "summary"].includes(key))) return true;
  for (const key of ["content", "summary"]) {
    if (item[key] !== undefined && (!Array.isArray(item[key]) || item[key].some(hasPartOutput))) return true;
  }
  return false;
}

function hasChatOutput(choice) {
  if (!choice || typeof choice !== "object") return true;
  if (Object.keys(choice).some(key => !["index", "delta", "message", "finish_reason", "logprobs"].includes(key))) return true;
  const delta = choice.delta ?? choice.message ?? {};
  if (!delta || typeof delta !== "object" || Array.isArray(delta)) return true;
  if (Object.keys(delta).some(key => !["role", "content", "refusal", "reasoning", "reasoning_content", "tool_calls", "function_call"].includes(key))) return true;
  return (delta.role !== undefined && delta.role !== "assistant") ||
    [delta.content, delta.refusal, delta.reasoning, delta.reasoning_content].some(hasStringOutput) ||
    hasArrayOutput(delta.tool_calls) || (delta.function_call !== undefined && delta.function_call !== null) ||
    (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== "") ||
    (choice.logprobs !== undefined && choice.logprobs !== null);
}

// null means harmless prelude; true means release unchanged; Response is an
// explicit early failure. Looking only in error envelopes avoids matching text
// in a perfectly good answer that quotes an error message.
function inspectEvent(frame, headers, retryAfterSeconds) {
  const lines = frame.split(/\r\n|\n|\r/);
  let name;
  const dataLines = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value; // SSE uses the last field, including an empty one.
    if (field === "data") dataLines.push(value);
  }
  const data = dataLines.join("\n");
  if (!data) return lines.every(line => !line || line.startsWith(":")) ? null : true;
  if (data === "[DONE]") return true;
  let j;
  try { j = JSON.parse(data); } catch { return true; }
  if (!j || typeof j !== "object") return true;
  const type = j.type ?? name;
  const knownTypes = ["message", "error", "response.failed", "response.completed", "response.created", "response.in_progress", "response.output_item.added", "response.output_item.done", "response.content_part.added"];
  const namedFailure = name === "error" || name === "response.failed";
  if (name && !knownTypes.includes(name)) return true;
  if (!namedFailure && type && !knownTypes.includes(type)) return true;
  if (typeof j.delta === "string" && j.delta) return true;
  if (j.item && hasOutput(j.item)) return true;
  if (j.part && hasPartOutput(j.part)) return true;
  if (Array.isArray(j.response?.output) && j.response.output.some(hasOutput)) return true;
  if (Array.isArray(j.choices) && j.choices.some(hasChatOutput)) return true;
  const error = j.error ?? j.response?.error ?? ((type === "error" || type === "response.failed" || name === "error" || name === "response.failed") ? j : null);
  if (error) return failureResponse(j, headers, retryAfterSeconds) ?? true;
  if (type === "response.completed") {
    const r = j.response;
    if (r?.status === "completed" && Array.isArray(r.output) && r.output.length === 0 &&
        r.usage?.input_tokens === 0 && r.usage?.output_tokens === 0) return emptyResponse(headers);
    return true;
  }
  if (Array.isArray(j.choices)) return null; // known chat role-only/usage prelude
  if (["response.created", "response.in_progress", "response.output_item.added", "response.output_item.done", "response.content_part.added"].includes(type)) return null;
  return true; // unknown protocol or event: fail open, not data loss
}

// CR ends a line immediately; a following LF (even in the next chunk) belongs
// to that same ending. This also handles legal mixed newline event separators.
function eventScanner(headers, retryAfterSeconds) {
  let line = "", lines = [], afterCR = false;
  return text => {
    for (const char of text) {
      if (afterCR && char === "\n") { afterCR = false; continue; }
      afterCR = false;
      if (char !== "\r" && char !== "\n") { line += char; continue; }
      afterCR = char === "\r";
      if (line) { lines.push(line); line = ""; continue; }
      const result = inspectEvent(lines.join("\n"), headers, retryAfterSeconds);
      lines = [];
      if (result !== null) return result;
    }
    return null;
  };
}

async function inspectStream(res, retryAfterSeconds) {
  if (!res.body) return res;
  const reader = res.body.getReader();
  const chunks = [];
  const decoder = new TextDecoder();
  const scan = eventScanner(res.headers, retryAfterSeconds);
  let bytes = 0, inflight, timer;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), PRELUDE_MS); });
  const cancel = reason => { void reader.cancel(reason).catch(() => {}); };
  // Keep the in-flight read if the inspection deadline expires. A fresh read
  // would skip that chunk; a tee/clone would buffer an unbounded unused branch.
  try {
    while (true) {
      inflight = reader.read();
      const next = await Promise.race([inflight, expired]);
      if (next === null) break;
      inflight = null;
      if (next.done) break;
      chunks.push(next.value);
      bytes += next.value.byteLength;
      if (bytes > PRELUDE_BYTES) break;
      const result = scan(decoder.decode(next.value, { stream: true }));
      if (result instanceof Response) { cancel("early upstream failure"); return result; }
      if (result === true) return replay();
    }
    return replay();
  } catch (error) {
    cancel(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }

  function replay() {
    let i = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (i < chunks.length) { controller.enqueue(chunks[i++]); return; }
        try {
          const next = await (inflight ?? reader.read());
          inflight = null;
          if (next.done) { reader.releaseLock(); controller.close(); }
          else controller.enqueue(next.value);
        } catch (error) { controller.error(error); }
      },
      cancel,
    }), { status: res.status, statusText: res.statusText, headers: decodedHeaders(res.headers) });
  }
}

export async function explainResponse(res, { retryAfterSeconds } = {}) {
  if (!res) return res;
  const waitSeconds = retrySeconds(retryAfterSeconds);
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 200 && /text\/event-stream/i.test(type)) return inspectStream(res, waitSeconds);
  if (![200, 400, 429].includes(res.status)) return res;
  // JSON success responses can also carry an error envelope. Ordinary successful
  // replies, unknown failures and non-JSON content remain untouched.
  if (res.status === 200 && !/\bjson\b/i.test(type)) return res;
  const text = await readCloneText(res, { maxBytes: 64 * 1024, timeoutMs: 2000 });
  if (text === null) return res;
  let j;
  try { j = JSON.parse(text); } catch { return res; }
  const error = j?.error ?? j?.response?.error ??
    ((res.status >= 400 || j?.type === "error" || j?.type === "response.failed") ? j : null);
  return error ? failureResponse(j, res.headers, waitSeconds) ?? res : res;
}

// ===========================================================================
// Plugin definition and exports
// ===========================================================================

export const AgentRouterAuthPlugin = async (input, options = {}) => {
  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "AgentRouter", npm: "@ai-sdk/openai", api: `${ENDPOINT}/v1`,
        models: declaredModels(),
      };
    },
    auth: {
      provider: PROVIDER,
      methods: [
        { type: "api", label: "AgentRouter 国际站（agentrouter.org）", prompts: ACCOUNT_PROMPTS,
          // A method choice renders as buttons in Magpie. Each credential is
          // then its own native field: username, password, API key, token.
          authorize: (inputs, context) => authorizeAccount(inputs, "org", context?.signal) },
        { type: "api", label: "AgentRouter 国内站（ps.air-outer.com）", prompts: ACCOUNT_PROMPTS,
          authorize: (inputs, context) => authorizeAccount(inputs, "air", context?.signal) },
      ],
      async loader(getAuth, provider) {
        const auth = (await getAuth()) ?? {};
        return {
          apiKey: apiKey(auth) || "agentrouter",
          async fetch(input, init = {}) {
            const key = apiKey(auth);
            if (!usableModelKey(key)) return Response.json({ error: {
              type: "invalid_request_error", code: "agentrouter_missing_api_key",
              message: "尚未配置模型 API Key，请在四项凭据入口填写。系统访问令牌和账号密码不能用于模型调用。",
            } }, { status: 400 });
            const h = new Headers(input instanceof Request ? input.headers : undefined);
            new Headers(init.headers ?? {}).forEach((v, k) => h.set(k, v));
            applyHeaders(h, headersOf(provider, auth));
            for (const name of ["Cookie", "Proxy-Authorization", "New-Api-User", "X-Api-Key"]) h.delete(name);
            h.set("Authorization", `Bearer ${key}`);
            return explainResponse(await fetch(input, { ...init, headers: h }), {
              retryAfterSeconds: meta(auth, "retryAfterSeconds") ?? options?.retryAfterSeconds,
            });
          },
        };
      },
      usage: usageOf, checkin: checkinOf,
    },
    provider: { id: PROVIDER, models: (provider, context) => modelsOf(provider, context) },
    "chat.headers": async (input, output) => {
      if (!isAgentRouterProvider(input?.model?.providerID) && !isAgentRouterProvider(input?.provider?.info?.id)) return;
      if (input.sessionID) output.headers["x-session-id"] = input.sessionID;
    },
  };
};

export default AgentRouterAuthPlugin;
export const _internal = { PROVIDER, SITES, CLIENT_HEADERS,
  parseHeaders, headersOf, applyHeaders, apiBase, siteBase, isURLish, declaredModels };
