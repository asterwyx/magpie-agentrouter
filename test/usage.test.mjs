import assert from "node:assert/strict";
import test from "node:test";
import plugin, { _internal } from "../src/index.mjs";
import { MAGPIE_PASSING } from "./fixtures/magpie-passing.mjs";

function keepLast(saved, reading) {
  if (!reading.error) return reading;
  if (!saved || !MAGPIE_PASSING.test(reading.error)) return reading;
  return { ...saved, asOf: true, readError: reading.error };
}

const metadata = { username: "fixture-user", password: "fixture-password", accessToken: "fixture-token", userId: "42", cookie: "session=obsolete" };
async function usage(t, response, auth = { key: "sk-fixture", metadata }, provider = {}, origins = ["https://agentrouter.org"], context = {}) {
  const original = globalThis.fetch, calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(new URL(url).origin, origins[Math.min(calls.length - 1, origins.length - 1)]);
    assert.equal(new URL(url).pathname, "/api/user/self");
    const h = new Headers(init.headers);
    assert.equal(h.get("authorization"), metadata.accessToken);
    assert.equal(h.get("new-api-user"), "42");
    assert.equal(h.has("cookie"), false);
    assert.equal(init.body, undefined);
    const current = Array.isArray(response) ? response[Math.min(calls.length - 1, response.length - 1)] : response;
    if (current instanceof Error) throw current;
    return current;
  };
  try { return { result: await (await plugin()).auth.usage(async () => auth, provider, context), calls }; }
  finally { globalThis.fetch = original; }
}

test("management token reads balance and percentages, never logs in", async t => {
  const { result, calls } = await usage(t, Response.json({ success: true, data: { id: 42, username: "fixture-user", quota: 75000000, used_quota: 25000000 } }));
  assert.equal(result.balance, "$150.00");
  assert.equal(result.windows[0].amount, 50);
  assert.equal(result.windows[0].limit, 200);
  assert.equal(result.windows[0].used, 25);
  assert.equal(result.windows[0].remaining, 75);
  assert.equal(calls.length, 1);
});

const groupedBalance = group => Response.json({
  success: true, data: { id: 42, username: metadata.username, group, quota: 75000000, used_quota: 25000000 },
});

test("a default group is shown verbatim beside the account name", async t => {
  const { result, calls } = await usage(t, groupedBalance("default"));
  assert.equal(result.plan, `${metadata.username} · default`);
  assert.equal(result.balance, "$150.00");
  assert.equal(result.windows[0].name, "Balance · default");
  assert.equal(result.windows[0].used, 25);
  assert.equal(result.windows[0].remaining, 75);
  assert.equal(result.windows[0].display, "$150.00 / $200.00");
  assert.deepEqual(calls, ["https://agentrouter.org/api/user/self"]);
  for (const secret of [metadata.password, metadata.accessToken, metadata.cookie, "sk-fixture"]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test("a core group keeps its exact value", async t => {
  const { result, calls } = await usage(t, groupedBalance("core"));
  assert.equal(result.plan, `${metadata.username} · core`);
  assert.equal(result.windows[0].name, "Balance · core");
  assert.equal(result.balance, "$150.00");
  assert.equal(calls.length, 1);
});

test("a missing group keeps the account name and shows no placeholder", async t => {
  const { result, calls } = await usage(t, groupedBalance(undefined));
  assert.equal(result.plan, metadata.username);
  assert.equal(result.windows[0].name, "Balance");
  assert.equal(result.balance, "$150.00");
  assert.equal(calls.length, 1);
});

for (const group of ["", "   ", null, 0, 42, true, {}, ["default"]]) {
  test("an invalid group is left out without a placeholder: " + JSON.stringify(group), async t => {
    const { result, calls } = await usage(t, groupedBalance(group));
    assert.equal(result.plan, metadata.username);
    assert.equal(result.windows[0].name, "Balance");
    assert.equal(result.balance, "$150.00");
    assert.doesNotMatch(result.plan, /null|undefined|\[\]|\{\}/);
    assert.equal(calls.length, 1);
  });
}

test("keepLast keeps the last successful group and the stale mark", async t => {
  const { result: success } = await usage(t, groupedBalance("core"));
  const { result: failed } = await usage(t, [new Response("<html>waf</html>"), new Response("<html>waf</html>")], undefined, {},
    ["https://agentrouter.org", "https://ps.air-outer.com"]);
  assert.equal(failed.plan, undefined);
  const kept = keepLast(success, failed);
  assert.equal(kept.plan, `${metadata.username} · core`);
  assert.equal(kept.windows[0].name, "Balance · core");
  assert.equal(kept.balance, "$150.00");
  assert.equal(kept.asOf, true);
  assert.equal(kept.readError, failed.error);
  assert.equal(keepLast(null, failed), failed);
});

const airAuth = { key: "sk-fixture", metadata: { ...metadata, site: "air", apiBase: "https://ps.air-outer.com/v1" } };
const balance = () => Response.json({
  success: true, data: { id: 42, username: "fixture-user", quota: 75000000, used_quota: 25000000 },
});

test("a domestic-site account prefers its own balance endpoint", async t => {
  const { result, calls } = await usage(t, balance(), airAuth, {}, ["https://ps.air-outer.com"]);
  assert.equal(result.balance, "$150.00");
  assert.deepEqual(calls, ["https://ps.air-outer.com/api/user/self"]);
});

test("balance falls back to the international site when the domestic site is unavailable", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), balance()], airAuth, {},
    ["https://ps.air-outer.com", "https://agentrouter.org"]);
  assert.equal(result.balance, "$150.00");
  assert.deepEqual(calls, [
    "https://ps.air-outer.com/api/user/self",
    "https://agentrouter.org/api/user/self",
  ]);
});

test("balance falls back to the domestic site when the international site is unavailable", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), balance()], undefined, {},
    ["https://agentrouter.org", "https://ps.air-outer.com"]);
  assert.equal(result.balance, "$150.00");
  assert.deepEqual(calls, [
    "https://agentrouter.org/api/user/self",
    "https://ps.air-outer.com/api/user/self",
  ]);
});

test("balance stops after one fallback when both sites fail", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), new Response("<html>waf</html>")], undefined, {},
    ["https://agentrouter.org", "https://ps.air-outer.com"]);
  assert.equal(result.balance, undefined);
  assert.match(result.error, /验证码拦截/);
  assert.equal(calls.length, 2);
});

test("captcha on the selected site stays transient when the fallback site refuses the same token", async t => {
  const fallbackRefusals = [
    Response.json({ success: false, message: metadata.accessToken }),
    Response.json({ success: false, message: metadata.accessToken }, { status: 403 }),
    Response.json({ success: true, data: { id: 99, quota: 1, used_quota: 1 } }),
  ];
  for (const fallback of fallbackRefusals) {
    const { result, calls } = await usage(t, [new Response("<html>waf</html>"), fallback], undefined, {},
      ["https://agentrouter.org", "https://ps.air-outer.com"]);
    assert.equal(result.balance, undefined);
    assert.deepEqual(result.windows, []);
    assert.equal(result.signIn, undefined);
    assert.match(result.error, /本次未能读取最新余额/);
    assert.equal(MAGPIE_PASSING.test(result.error), true);
    assert.equal(calls.length, 2);
    const saved = { balance: "$150.00", windows: [{ name: "Balance" }] };
    const kept = keepLast(saved, result);
    assert.equal(kept.balance, "$150.00");
    assert.equal(kept.asOf, true);
    for (const secret of [metadata.password, metadata.accessToken, metadata.cookie, "sk-fixture"]) {
      assert.equal(result.error.includes(secret), false);
    }
  }
});

test("a JSON verification refusal from the site is transient captcha, not a rejected token", async t => {
  for (const message of ["请完成滑块验证", "Turnstile token 为空", "访问被 aliyun_waf 拦截"]) {
    const refusal = () => Response.json({ success: false, message });
    const { result, calls } = await usage(t, [refusal(), refusal()], undefined, {},
      ["https://agentrouter.org", "https://ps.air-outer.com"]);
    assert.equal(result.balance, undefined);
    assert.equal(result.signIn, undefined);
    assert.match(result.error, /验证码拦截/);
    assert.match(result.error, /本次未能读取最新余额/);
    assert.equal(MAGPIE_PASSING.test(result.error), true);
    assert.equal(calls.length, 2);
    assert.equal(result.error.includes(message), false);
  }
});

test("real zero balance stays zero", async t => {
  const { result } = await usage(t, Response.json({ success: true, data: { id: 42, quota: 0, used_quota: 500000 } }));
  assert.equal(result.balance, "$0.00");
  assert.equal(result.windows[0].used, 100);
});

const failures = [
  ["captcha", [new Response("<html>" + metadata.accessToken), new Response("<html>" + metadata.accessToken)], { siteFailure: true, reason: /验证码拦截/ }],
  ["token rejection", Response.json({ success: false, message: metadata.accessToken }), { siteFailure: false, signIn: "expired", reason: /站点拒绝了凭据/ }],
  ["wrong account", Response.json({ success: true, data: { id: 99, quota: 1, used_quota: 1 } }), { siteFailure: false, signIn: "expired", reason: /账号不一致/ }],
  ["missing identity", Response.json({ success: true, data: { quota: 1, used_quota: 1 } }), { siteFailure: false, signIn: "expired", reason: /账号不一致/ }],
  ["missing quota", Response.json({ success: true, data: { id: 42 } }), { siteFailure: false, reason: /有效额度字段/ }],
  ["invalid quota", Response.json({ success: true, data: { id: 42, quota: null, used_quota: -1 } }), { siteFailure: false, reason: /有效额度字段/ }],
  ["HTTP failure", [Response.json({ success: true, data: { id: 42, quota: 1, used_quota: 1 } }, { status: 500 }), Response.json({ success: true, data: { id: 42, quota: 1, used_quota: 1 } }, { status: 500 })], { siteFailure: true, reason: /站点暂时不可用/ }],
  ["upstream error with secret", [Response.json({ success: false, message: metadata.accessToken }, { status: 502 }), Response.json({ success: false, message: metadata.accessToken }, { status: 502 })], { siteFailure: true, reason: /站点暂时不可用/ }],
  ["invalid response", [new Response("not json " + metadata.accessToken), new Response("not json " + metadata.accessToken)], { siteFailure: true, reason: /格式无法确认/ }],
  ["network", new Error(metadata.password), { siteFailure: true, reason: /网络请求失败或超时/ }],
];

for (const [name, response, { siteFailure, signIn, reason }] of failures) test(name + " never falls back to another credential", async t => {
  const { result, calls } = await usage(t, response, undefined, {}, siteFailure
    ? ["https://agentrouter.org", "https://ps.air-outer.com"]
    : ["https://agentrouter.org"]);
  assert.equal(result.balance, undefined);
  assert.deepEqual(result.windows, []);
  assert.match(result.error, /余额查询失败/);
  assert.equal(result.signIn, signIn);
  assert.match(result.error, reason);
  assert.equal(MAGPIE_PASSING.test(result.error), true);
  const saved = { balance: "$150.00", windows: [{ name: "Balance" }] };
  assert.match(result.error, /本次未能读取最新余额/);
  const kept = keepLast(saved, result);
  assert.equal(kept.balance, "$150.00");
  assert.equal(kept.error, undefined);
  assert.equal(kept.asOf, true);
  assert.equal(kept.readError, result.error);
  assert.equal(keepLast(null, result), result);
  assert.equal(calls.length, siteFailure ? 2 : 1);
  for (const secret of [metadata.password, metadata.accessToken, metadata.cookie, "sk-fixture"]) assert.equal(result.error.includes(secret), false);
});

test("missing management token or ID makes no request", async t => {
  for (const md of [{ username: metadata.username, password: metadata.password }, { accessToken: metadata.accessToken }]) {
    const { result, calls } = await usage(t, null, { key: "sk-fixture", metadata: md });
    assert.equal(calls.length, 0);
    assert.equal(result.balance, undefined);
    assert.deepEqual(result.windows, []);
    assert.equal(result.signIn, undefined);
    assert.match(result.error, /系统访问令牌|登录会话/);
    assert.match(result.error, /本次未能读取最新余额/);
    assert.equal(MAGPIE_PASSING.test(result.error), true);
    const saved = { balance: "$150.00", windows: [{ name: "Balance" }] };
    assert.equal(keepLast(saved, result).balance, "$150.00");
    assert.equal(keepLast(null, result), result);
  }
});

test("cancelled balance read carries a passing reason and reuses a saved reading", async t => {
  const controller = new AbortController();
  controller.abort();
  const { result, calls } = await usage(t, null, undefined, {}, ["https://agentrouter.org"], { signal: controller.signal });
  assert.equal(calls.length, 0);
  assert.equal(result.balance, undefined);
  assert.deepEqual(result.windows, []);
  assert.equal(result.signIn, undefined);
  assert.match(result.error, /操作已取消/);
  assert.match(result.error, /本次未能读取最新余额/);
  assert.equal(MAGPIE_PASSING.test(result.error), true);
  const saved = { balance: "$150.00", windows: [{ name: "Balance" }] };
  assert.equal(keepLast(saved, result).balance, "$150.00");
  assert.equal(keepLast(null, result), result);
});

test("an untrusted configured site is never contacted and falls back only to the other trusted site", async t => {
  const auth = { key: "sk-fixture", metadata: { ...metadata, siteURL: "https://untrusted.test" } };
  const { result, calls } = await usage(t, balance(), auth, {}, ["https://ps.air-outer.com"]);
  assert.equal(result.balance, "$150.00");
  assert.deepEqual(calls, ["https://ps.air-outer.com/api/user/self"]);
});

test("endpoint compatibility and declared models are preserved", () => {
  assert.equal("DECLARED_MODELS" in _internal, false);
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "sk-fixture" } }), "https://agentrouter.org/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test/v1" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test/v1/" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({ endpoint: "https://relay.test/v1" }, { metadata: {} }), "https://relay.test/v1");
  assert.deepEqual(Object.keys(_internal.declaredModels()), ["gpt-6.2-astra", "gpt-6.2-sol"]);
});
