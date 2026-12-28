import assert from 'node:assert/strict';
import { test } from 'node:test';
import { _internal } from '../src/index.mjs';

const { explainResponse } = _internal;

const groupRefusal = (status, message, code = "model_not_found") =>
  new Response(JSON.stringify({ error: { message, type: "new_api_error", code } }), {
    status, headers: { "content-type": "application/json; charset=utf-8" },
  });

test("a model its account group cannot serve is rewritten as a model-level refusal", async () => {
  const cases = [
    [503, "分组 default 下模型 gpt-6.3-astra 无可用渠道（distributor） (request id: r1)", "gpt-6.3-astra", "group default"],
    [503, "当前分组 default 下对于模型 gpt-6.3-astra 无可用渠道", "gpt-6.3-astra", "group default"],
    [503, "分组 core 下模型 gpt-6.3-astra 的可用渠道不存在（retry） (request id: r2)", "gpt-6.3-astra", "group core"],
    [404, "当前请求可用的分组中未配置模型 gpt-6.3-astra (request id: r3)", "gpt-6.3-astra", "this account's group"],
    [503, "No available channel for model gpt-6.3-astra under group default (distributor)", "gpt-6.3-astra", "group default"],
    [404, "Model gpt-6.3-astra is not configured for any group available to this request", "gpt-6.3-astra", "this account's group"],
    [403, "该令牌无权访问模型 gpt-6.3-astra (request id: r4)", "gpt-6.3-astra", "this account's group"],
    [503, "分組 neon 下模型 gemini-4-neon1 無可用管道（distributor）", "gemini-4-neon1", "group neon"],
    [503, "當前分組 neon 下對於模型 gemini-4-neon1 無可用管道", "gemini-4-neon1", "group neon"],
  ];
  for (const [status, message, model, where] of cases) {
    const rewritten = await explainResponse(groupRefusal(status, message));
    assert.equal(rewritten.status, 404, message);
    const body = await rewritten.json();
    assert.equal(body.error.type, "invalid_request_error");
    assert.equal(body.error.code, "model_not_found");
    assert.equal(body.error.message, `model not available under ${where}: ${model}`);
    assert.ok(body.error.message.endsWith(model));
    assert.ok(!message.includes("request id") || !body.error.message.includes("request id"));
    // Magpie's provider.ModelUnserved window, and the words it excludes.
    assert.match(body.error.message, /model.{0,80}not (supported|accessible|available|found|enabled|allowed)/i);
    assert.doesNotMatch(body.error.message, /token|api.?key|credential|sign.?in|expired|session|令牌|密钥|登录|过期|额度|余额|限流/i);
  }
});

test("other 503, 404 and 403 answers pass through unchanged", async () => {
  const untouched = [
    groupRefusal(403, "无权访问 core 分组", ""),
    groupRefusal(403, "无权访问该分组", ""),
    groupRefusal(503, "获取分组 default 下模型 gpt-6.3-astra 的可用渠道失败（distributor）：boom"),
    groupRefusal(503, "分组 default 负载已饱和，请稍后再试"),
    groupRefusal(503, "upstream exploded", "server_error"),
    groupRefusal(404, "model gpt-6.3-astra was retired"),
  ];
  for (const response of untouched) {
    assert.equal(await explainResponse(response), response);
  }
  const html = new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
  assert.equal(await explainResponse(html), html);
  const injected = groupRefusal(503, "分组 default 下模型 gpt 令牌 无可用渠道（distributor）");
  assert.equal(await explainResponse(injected), injected);
});

test("approved server_error code mapping is HTTP 500", async () => {
  const response = new Response(JSON.stringify({ error: { code: "server_error", message: "Synthetic server failure" } }), { headers: { "content-type": "application/json" } });
  const result = await explainResponse(response);
  assert.equal(result.status, 500);
  assert.equal((await result.json()).error.type, "agent_router_upstream_error");
});

test("approved numeric strings and msg envelopes are recognized conservatively", async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    const response = new Response(JSON.stringify({ error: { status: String(status), msg: "Synthetic message" } }), { headers: { "content-type": "application/json" } });
    const result = await explainResponse(response);
    assert.equal(result.status, status);
    assert.equal((await result.json()).error.upstream, "Synthetic message");
  }
  const nested = new Response(JSON.stringify({ error: { msg: JSON.stringify({ error: { code: "rate_limit_exceeded", msg: "Synthetic nested message" } }) } }), { headers: { "content-type": "application/json" } });
  assert.equal((await explainResponse(nested)).status, 429);
  for (const status of ["401", "402", "403"]) {
    const response = new Response(JSON.stringify({ error: { status, code: "high_demand", msg: "currently experiencing high demand" } }), { headers: { "content-type": "application/json" } });
    assert.equal(await explainResponse(response), response);
  }
});

test("approved busy phrase is classified only in explicit non-business errors", async () => {
  const phrase = "We are currently experiencing high demand. Please try again later.";
  for (const body of [{ error: { message: phrase } }, { error: { msg: phrase } }]) {
    const result = await explainResponse(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error.type, "agent_router_upstream_busy");
  }
  for (const body of [{ message: phrase }, { error: { message: "high demand" } }, { error: { code: "invalid_api_key", message: phrase } }]) {
    const response = new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    assert.equal(await explainResponse(response), response);
  }
});

const enc = new TextEncoder();
const sse = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });

test('A prelude over 64 KiB is released byte-for-byte without more reads', async () => {
  const bytes = enc.encode(': ' + 'x'.repeat(65 * 1024) + '\n\n');
  let source;
  const body = new ReadableStream({ start(c) { source = c; c.enqueue(bytes); } });
  const res = await explainResponse(sse(body));
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  assert.deepEqual((await reader.read()).value, bytes);
  source.close();
  assert.equal((await reader.read()).done, true);
});

test('The inspection deadline releases a quiet prelude without losing its pending read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let source;
  const response = explainResponse(sse(new ReadableStream({ start(c) { source = c; } })));
  t.mock.timers.tick(15_000);
  const res = await response;
  const bytes = enc.encode('data: {"choices":[{"delta":{"content":"after deadline"}}]}\n\n');
  source.enqueue(bytes);
  source.close();
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test('Cancelling a replayed body cancels the upstream reader', async () => {
  let cancelled = false;
  const bytes = enc.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
  const res = await explainResponse(sse(new ReadableStream({
    start(c) { c.enqueue(bytes); },
    cancel() { cancelled = true; },
  })));
  await res.body.cancel('caller left');
  assert.equal(cancelled, true);
});

test('Replayed SSE drops entity metadata that no longer matches the decoded body', async () => {
  const bytes = enc.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
  const res = await explainResponse(new Response(new ReadableStream({
    start(c) { c.enqueue(bytes); c.close(); },
  }), {
    headers: {
      'content-type': 'text/event-stream',
      'content-encoding': 'gzip',
      'content-length': '69',
      etag: '"fixture"',
      'x-request-id': 'rid',
    },
  }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-encoding'), null);
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(res.headers.get('etag'), null);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('x-request-id'), 'rid');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test('JSON inspection accepts exactly 64 KiB but fails open above the byte budget', async () => {
  const small = JSON.stringify({ error: { code: 'server_error', message: 'fixture' } });
  for (const size of [64 * 1024, 64 * 1024 + 1]) {
    const text = small + ' '.repeat(size - enc.encode(small).byteLength);
    const original = new Response(text, { headers: { 'content-type': 'application/json' } });
    const result = await explainResponse(original);
    if (size === 64 * 1024) assert.equal(result.status, 500);
    else {
      assert.equal(result, original);
      assert.equal(await result.text(), text);
    }
  }
});

test('Invalid JSON UTF8 fails open instead of classifying replacement characters', async () => {
  const prefix = enc.encode('{"error":{"code":"server_error","message":"');
  const suffix = enc.encode('"}}');
  const bytes = new Uint8Array([...prefix, 255, ...suffix]);
  const original = new Response(bytes, { headers: { 'content-type': 'application/json' } });
  const result = await explainResponse(original);
  assert.equal(result, original);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test('A stalled JSON clone fails open within the two-second deadline without waiting for cancel', { timeout: 5000 }, async () => {
  let source, timer;
  const prefix = enc.encode('{"error":');
  const original = new Response(new ReadableStream({ start(c) { source = c; c.enqueue(prefix); } }), {
    headers: { 'content-type': 'application/json' },
  });
  const pending = explainResponse(original);
  try {
    const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(null), 2700); })]);
    assert.equal(result, original);
  } finally {
    clearTimeout(timer);
    source.close();
    await pending;
  }
  assert.deepEqual(new Uint8Array(await original.arrayBuffer()), prefix);
});

test('JSON inspection leaves out-of-scope statuses and unrecognized envelopes untouched', async () => {
  for (const status of [201, 401, 403, 500, 502, 503, 504]) {
    const text = JSON.stringify({ error: { code: 'server_error' } });
    const original = new Response(text, { status, headers: { 'content-type': 'application/json' } });
    assert.equal(await explainResponse(original), original);
    assert.equal(await original.text(), text);
  }
  for (const value of [{ error: {} }, { output: [{ text: 'server_error' }] }, { message: 'fixture', status: 503 }]) {
    const text = JSON.stringify(value);
    const original = new Response(text, { headers: { 'content-type': 'application/json' } });
    assert.equal(await explainResponse(original), original);
    assert.equal(await original.text(), text);
  }
});

test('Known JSON errors retain the existing HTTP400 and HTTP429 inspection scope', async () => {
  for (const status of [200, 400, 429]) {
    const result = await explainResponse(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), {
      status, headers: { 'content-type': 'application/json', 'retry-after': 'Thu, 01 Jan 2026 00:00:00 GMT' },
    }));
    assert.equal(result.status, 429);
    assert.equal(result.headers.get('retry-after'), 'Thu, 01 Jan 2026 00:00:00 GMT');
  }
});

test('JSON reader errors fail open and preserve the original read error', async () => {
  const problem = new Error('fixture source broke');
  const original = new Response(new ReadableStream({ start(c) { c.error(problem); } }), {
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(await explainResponse(original), original);
  await assert.rejects(original.text(), /fixture source broke/);
});

test('Replay applies backpressure and never observes late error bytes', async () => {
  const first = enc.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
  const late = enc.encode('event: error\ndata: {"code":"server_error"}\n\n');
  const chunks = [first, late];
  let reads = 0;
  const result = await explainResponse(sse(new ReadableStream({
    pull(c) { reads++; if (chunks.length) c.enqueue(chunks.shift()); else c.close(); },
  }, { highWaterMark: 0 })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(result.status, 200);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), new Uint8Array([...first, ...late]));
});

test('Early SSE cancellation does not await an upstream cancel promise', { timeout: 1000 }, async () => {
  let cancelled = false;
  const result = await explainResponse(sse(new ReadableStream({
    start(c) { c.enqueue(enc.encode('event: error\ndata: {"code":"server_error"}\n\n')); },
    cancel() { cancelled = true; return new Promise(() => {}); },
  })));
  assert.equal(result.status, 500);
  assert.equal(cancelled, true);
});

test('Malformed metadata is unknown data, not a parser exception or an invented 429', async () => {
  const text = 'event: strange\ndata: {"response":{"output":{}},"item":{"type":"message","content":3}}\n\n';
  const res = await explainResponse(sse(text));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), text);
});
