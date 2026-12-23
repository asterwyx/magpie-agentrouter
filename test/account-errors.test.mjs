import assert from "node:assert/strict";
import test from "node:test";
import { _internal } from "../src/index.mjs";
import { MAGPIE_PASSING } from "./fixtures/magpie-passing.mjs";

const { accountError, accountErrorReason, balanceError, balanceErrorReason } = _internal;

const ACCOUNT_CODES = [
  "missing-password", "missing-token", "missing-key", "missing-session",
  "missing-id", "missing-quota", "verification", "identity", "rejected",
  "rejected-client", "rejected-key", "captcha", "cancelled", "network",
  "upstream", "invalid-response", "untrusted-site",
];

const BALANCE_CODES = [
  "network", "upstream", "captcha", "invalid-response", "untrusted-site",
  "missing-quota", "missing-token", "missing-id", "missing-password",
  "missing-key", "missing-session", "verification", "identity", "rejected",
  "rejected-client", "rejected-key", "cancelled",
];

test("account and balance reasons use independent data structures", () => {
  assert.ok(accountErrorReason instanceof Map);
  assert.equal(balanceErrorReason instanceof Map, false);
  assert.equal(Array.isArray(balanceErrorReason), false);
  const accountValue = accountErrorReason.get("rejected");
  const balanceValue = balanceErrorReason.rejected;
  assert.deepEqual(Object.keys(accountValue).sort(), ["phrase", "reason"]);
  assert.equal(Array.isArray(balanceValue), true);
  assert.equal(balanceValue.length, 2);
  assert.notEqual(accountValue, balanceValue);
});

test("every account code maps to a passing phrase and its real reason", () => {
  assert.deepEqual([...accountErrorReason.keys()].sort(), ACCOUNT_CODES.slice().sort());
  for (const [code, entry] of accountErrorReason) {
    const message = accountError(code, "登录");
    assert.equal(MAGPIE_PASSING.test(message), true, code + " must match keepLast: " + message);
    assert.ok(message.includes(entry.phrase), code + " must show its phrase");
    assert.ok(message.includes(entry.reason), code + " must show its real reason");
  }
});

test("every balance code maps to a passing phrase and its real reason", () => {
  assert.deepEqual(Object.keys(balanceErrorReason).sort(), BALANCE_CODES.slice().sort());
  for (const [code, [phrase, reason]] of Object.entries(balanceErrorReason)) {
    const message = balanceError(code);
    assert.equal(MAGPIE_PASSING.test(message), true, code + " must match keepLast: " + message);
    assert.ok(message.includes(phrase), code + " must show its phrase");
    assert.ok(message.includes(reason), code + " must show its real reason");
    assert.match(message, /本次未能读取最新余额/);
    assert.match(message, /未使用密码或 API Key 回退查询/);
  }
});

test("unknown codes still carry a passing phrase and a visible reason", () => {
  for (const message of [accountError("unknown", "登录"), balanceError("unknown")]) {
    assert.equal(MAGPIE_PASSING.test(message), true);
    assert.match(message, /service unavailable/);
    assert.match(message, /站点响应异常/);
  }
});

test("the passing check rejects text that lost its mapped phrase", () => {
  const reasonOnly = "AgentRouter：登录失败（站点拒绝了凭据，请核对账号密码）";
  assert.equal(MAGPIE_PASSING.test(reasonOnly), false);
  const mutated = balanceError("rejected").replace("service unavailable", "凭据被拒绝");
  assert.equal(MAGPIE_PASSING.test(mutated), false);
});
