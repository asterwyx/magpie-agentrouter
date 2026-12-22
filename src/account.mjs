// Account operations are deliberately separate from model requests.
// Passwords only go to login; management tokens and model keys only go to
// their own endpoints. A login session is used only when a field is blank.
import { CLIENT_HEADERS } from "./headers.mjs";

export const SITES = {
  org: { name: "AgentRouter", api: "https://agentrouter.org", site: "https://agentrouter.org" },
  air: { name: "AgentRouter (ps.air-outer.com)", api: "https://ps.air-outer.com", site: "https://ps.air-outer.com" },
};

export function meta(auth, name) {
  const flat = auth?.[name];
  if (flat !== undefined && flat !== null && String(flat).trim() !== "") return flat;
  return auth?.metadata?.[name];
}

export function usableModelKey(value) {
  return typeof value === "string" && !!value.trim() &&
    !["agentrouter", "your_api_key"].includes(value.trim().toLowerCase()) &&
    !/[*…<>]|\.\.\.|\s/.test(value.trim());
}

const text = value => typeof value === "string" ? value.trim() : "";
const numericId = value => /^[1-9][0-9]*$/.test(String(value ?? "")) ? String(value) : "";
const required = value => text(value) && !/[\x00-\x1f\x7f]/.test(value) && value.length <= 4096;
const tokenValid = value => required(value) && !/\s/.test(text(value));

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

const CAPTCHA_REFUSAL = /(?:captcha|turnstile|验证码|人机验证|滑块|访问验证|aliyun_waf)/i;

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

export async function passwordLogin(base, auth, signal) {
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

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const CHECKIN_REWARD = /每日签到成功\s*[，,]\s*增加额度\s*[$＄]\s*(\d+(?:\.\d{1,2})?)\s*额度/;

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

function modelKey(value) {
  const key = text(value);
  return key ? (key.startsWith("sk-") ? key : `sk-${key}`) : "";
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

export async function tokenBalance(base, auth, signal) {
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

const BALANCE_FALLBACK_ERRORS = new Set([
  "network", "upstream", "captcha", "invalid-response", "untrusted-site",
]);

// Balance prefers the account's selected site. Only a site-side failure
// falls back to the other trusted AgentRouter site with the same token;
// credential rejection and identity mismatch stay on the site that answered.
export async function tokenBalanceWithFallback(primary, alternate, auth, signal) {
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

export async function authorizeAccount(inputs, site = "org", signal) {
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

export async function passwordCheckin(base, auth, signal) {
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
