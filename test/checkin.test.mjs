import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/index.mjs";

const metadata = { username: "fixture-user", password: "fixture-password", accessToken: "fixture-token", userId: "42" };
const sessionCookie = "session=fixture-session";
const logMarker = "fixture-log-secret";
const apiKey = "sk-fixture";
const loginOK = (checkedIn, group) => ({ success: true, data: {
  id: 42,
  ...(checkedIn === undefined ? {} : { checked_in: checkedIn }),
  ...(group === undefined ? {} : { group }),
} });
const logItems = items => ({ success: true, data: { items } });
const nowSeconds = () => Math.floor(Date.now() / 1000);
const record = (content, createdAt = nowSeconds() - 30, type = 4) => ({ type, content, created_at: createdAt });

function toResponse(value, status = 200, headers) {
  if (value instanceof Error) throw value;
  if (value instanceof Response) return value;
  if (typeof value === "string") return new Response(value, { status, headers });
  return Response.json(value, { status, headers });
}

async function run(t, {
  login = loginOK(true), log = logItems([]), status = 200, logStatus = 200,
  auth = { key: apiKey, metadata }, origin = "https://agentrouter.org", loginHeaders,
} = {}) {
  const original = globalThis.fetch, calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    const request = new URL(String(url));
    calls.push({ url: request, init });
    if (request.pathname === "/api/user/login") {
      assert.equal(request.origin, origin);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "manual");
      const h = new Headers(init.headers);
      assert.equal(h.has("authorization"), false);
      assert.equal(h.has("cookie"), false);
      assert.equal(h.has("new-api-user"), false);
      assert.deepEqual(JSON.parse(init.body), { username: metadata.username, password: metadata.password });
      return toResponse(login, status, loginHeaders === undefined
        ? { "set-cookie": `${sessionCookie}; Path=/; HttpOnly` }
        : loginHeaders);
    }
    if (request.pathname === "/api/log/self") {
      assert.equal(request.origin, origin);
      assert.equal(request.search, "?p=1&page_size=20");
      assert.equal(init.redirect, "manual");
      const h = new Headers(init.headers);
      assert.equal(h.get("cookie"), sessionCookie);
      assert.equal(h.get("new-api-user"), "42");
      assert.equal(h.has("authorization"), false);
      assert.equal(init.body, undefined);
      return toResponse(log, logStatus);
    }
    assert.fail("unexpected request: " + request.pathname);
  };
  try {
    const result = await (await plugin()).auth.checkin(async () => auth, {});
    for (const secret of [metadata.password, metadata.accessToken, apiKey, sessionCookie, logMarker]) {
      assert.equal(JSON.stringify(result).includes(secret), false);
    }
    return { result, calls };
  } finally {
    globalThis.fetch = original;
  }
}

test("claimed returns the actual credit from today's check-in log", async t => {
  const { result, calls } = await run(t, {
    log: logItems([record(`每日签到成功， 增加额度 $25 额度 ${logMarker}`)]),
  });
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 25);
  assert.match(result.message, /checked_in=true/);
  assert.match(result.message, /\$25\.00/);
  assert.deepEqual(calls.map(call => call.url.pathname), ["/api/user/login", "/api/log/self"]);
});

test("claimed names the group from the login response", async t => {
  const { result, calls } = await run(t, { login: loginOK(true, "default") });
  assert.equal(result.outcome, "claimed");
  assert.match(result.message, /checked_in=true/);
  assert.match(result.message, /分组 default/);
  assert.deepEqual(calls.map(call => call.url.pathname), ["/api/user/login", "/api/log/self"]);
});

test("done names the group from the login response", async t => {
  const { result, calls } = await run(t, { login: loginOK(false, "core") });
  assert.equal(result.outcome, "done");
  assert.match(result.message, /checked_in=false/);
  assert.match(result.message, /分组 core/);
  assert.deepEqual(calls.map(call => call.url.pathname), ["/api/user/login", "/api/log/self"]);
});

for (const group of [undefined, "", "   ", null, 42, true, {}]) {
  test("a missing or invalid group keeps the existing check-in message: " + JSON.stringify(group), async t => {
    const { result, calls } = await run(t, { login: loginOK(true, group) });
    assert.equal(result.outcome, "claimed");
    assert.equal(result.message, "AgentRouter：登录成功，站点报告 checked_in=true（已签到）；新增额度和金额以站点账单为准");
    assert.deepEqual(calls.map(call => call.url.pathname), ["/api/user/login", "/api/log/self"]);
  });
}

test("done reads today's existing record without counting it twice", async t => {
  const { result, calls } = await run(t, {
    login: loginOK(false),
    log: logItems([record(`每日签到成功， 增加额度 ＄5.50 额度 ${logMarker}`)]),
  });
  assert.equal(result.outcome, "done");
  assert.equal(result.credit, 5.5);
  assert.match(result.message, /checked_in=false/);
  assert.match(result.message, /\$5\.50/);
  assert.deepEqual(calls.map(call => call.url.pathname), ["/api/user/login", "/api/log/self"]);
});

test("cross-day records are ignored", async t => {
  const { result } = await run(t, {
    log: logItems([record("每日签到成功， 增加额度 $25 额度", nowSeconds() - 86400)]),
  });
  assert.equal(result.outcome, "claimed");
  assert.equal("credit" in result, false);
  assert.doesNotMatch(result.message, /\$25/);
});

test("invalid log timestamps are ignored without changing the result", async t => {
  const { result } = await run(t, {
    log: logItems([
      record("每日签到成功， 增加额度 $25 额度", 1e30),
      record("每日签到成功， 增加额度 $25 额度", "not-a-date"),
    ]),
  });
  assert.equal(result.outcome, "claimed");
  assert.equal("credit" in result, false);
});

test("an empty log or a non-check-in record has no credit", async t => {
  for (const log of [logItems([]), logItems([record("接口调用消耗额度 $25", nowSeconds() - 30, 1)])]) {
    const { result } = await run(t, { log });
    assert.equal(result.outcome, "claimed");
    assert.equal("credit" in result, false);
  }
});

test("multiple same-day records use the latest amount, never a sum", async t => {
  const now = nowSeconds();
  const { result } = await run(t, {
    log: logItems([
      record("每日签到成功， 增加额度 $25 额度", now - 120),
      record("每日签到成功， 增加额度 $10 额度", now - 60),
    ]),
  });
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 10);
});

for (const content of [
  "每日签到成功， 增加额度 若干额度",
  "每日签到成功， 增加额度 $25",
  "每日签到成功， 增加额度 $25.999 额度",
  null,
]) {
  test("unrecognized reward text has no credit: " + String(content), async t => {
    const { result } = await run(t, { log: logItems([record(content)]) });
    assert.equal(result.outcome, "claimed");
    assert.equal("credit" in result, false);
  });
}

for (const [name, log, logStatus] of [
  ["network failure", new Error(logMarker), 200],
  ["captcha page", "<html>" + logMarker + "</html>", 403],
  ["invalid JSON", "{" + logMarker, 200],
  ["HTTP failure", { success: true, data: { items: [record("每日签到成功， 增加额度 $25 额度")] } }, 500],
  ["missing items", { success: true, data: {} }, 200],
  ["oversized response", new Response("x".repeat(64 * 1024 + 1)), 200],
]) {
  test("log " + name + " keeps the check-in result and omits credit", async t => {
    const { result, calls } = await run(t, { log, logStatus });
    assert.equal(result.outcome, "claimed");
    assert.equal("credit" in result, false);
    assert.equal(calls.length, 2);
  });
}

test("a failed log keeps the done result", async t => {
  const { result } = await run(t, {
    login: loginOK(false),
    log: new Error(logMarker),
  });
  assert.equal(result.outcome, "done");
  assert.equal("credit" in result, false);
});

test("a login without a session skips the log request", async t => {
  const { result, calls } = await run(t, { loginHeaders: {} });
  assert.equal(result.outcome, "claimed");
  assert.equal("credit" in result, false);
  assert.equal(calls.length, 1);
});

test("the domestic site reads its own log endpoint", async t => {
  const airAuth = { key: apiKey, metadata: { ...metadata, site: "air" } };
  const { result, calls } = await run(t, {
    auth: airAuth,
    origin: "https://ps.air-outer.com",
    log: logItems([record("每日签到成功， 增加额度 $25 额度")]),
  });
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 25);
  assert.deepEqual(calls.map(call => call.url.origin), ["https://ps.air-outer.com", "https://ps.air-outer.com"]);
});

for (const [marker, outcome] of [[true, "claimed"], [false, "done"], [undefined, "failed"], ["true", "failed"], [1, "failed"], [null, "failed"]]) {
  test("reward marker " + marker + " gives " + outcome, async t => {
    const { result, calls } = await run(t, { login: loginOK(marker) });
    assert.equal(result.outcome, outcome);
    assert.equal("credit" in result, false);
    assert.equal(calls.length, marker === true || marker === false ? 2 : 1);
    if (marker === true) {
      assert.match(result.message, /checked_in=true/);
      assert.doesNotMatch(result.message, /新增额度已到账/);
    }
  });
}

test("saved flat account fields also work", async t => {
  const result = (await run(t, {
    auth: { type: "api", key: apiKey, ...metadata },
  })).result;
  assert.equal(result.outcome, "claimed");
});

for (const [name, data, status, outcome] of [
  ["wrong password", { success: false, message: metadata.password }, 200, "ineligible"],
  ["wrong account", { success: true, data: { id: 99, checked_in: true } }, 200, "ineligible"],
  ["missing account", { success: true, data: { checked_in: true } }, 200, "ineligible"],
  ["missing success", { data: { id: 42, checked_in: true } }, 200, "failed"],
  ["HTTP failure", { success: true, data: { id: 42, checked_in: true } }, 500, "failed"],
  ["captcha", "<html>" + metadata.password + "</html>", 403, "captcha"],
  ["network", new Error(metadata.password), 200, "failed"],
]) test(name + " is not a successful check-in", async t => {
  const { result, calls } = await run(t, { login: data, status });
  assert.equal(result.outcome, outcome);
  assert.equal(calls.length, 1);
});

test("missing password does not try the model Key or token", async t => {
  const { result, calls } = await run(t, { auth: { key: apiKey, metadata: { accessToken: metadata.accessToken } } });
  assert.equal(result.outcome, "ineligible");
  assert.equal(calls.length, 0);
});

test("missing saved identity never signs another account in", async t => {
  const { result, calls } = await run(t, {
    auth: { key: apiKey, metadata: { username: metadata.username, password: metadata.password } },
  });
  assert.equal(result.outcome, "ineligible");
  assert.equal(calls.length, 0);
});
