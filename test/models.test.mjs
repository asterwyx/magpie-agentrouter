import assert from "node:assert/strict";
import test from "node:test";
import { enrichModel, PRICING_FALLBACK } from "../src/models.mjs";
import plugin from "../src/index.mjs";


test("unknown model metadata is left unknown rather than filled with generic guesses", () => {
  const model = enrichModel({ id: "unlisted-model-x" });
  assert.equal(model.name, "unlisted-model-x");
  assert.equal(model.limit, undefined);
  assert.equal(model.reasoning, undefined);
  assert.equal(model.variants, undefined);
});

test("live model fields are used as given", () => {
  const model = enrichModel({
    id: "gpt-5.6-sol",
    context_length: 2_000_000,
    max_output_tokens: 64_000,
    supported_endpoint_types: ["openai"],
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  });
  assert.equal(model.limit.context, 2_000_000);
  assert.equal(model.limit.output, 64_000);
  assert.deepEqual(model.endpoints, ["openai"]);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.modalities.input, ["text", "image"]);
  assert.equal(model.provider.npm, "@ai-sdk/openai");
});

test("live reasoning options become variants", () => {
  const model = enrichModel({
    id: "gpt-6.2-sol",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
  });
  assert.deepEqual(Object.keys(model.variants), ["low", "high"]);
});

test("live models use per-model SDK protocols and the selected site's API roots", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requested = [];
  const pricing = [
    { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
    { model_name: "claude-opus-5", supported_endpoint_types: ["anthropic"] },
    { model_name: "deepseek-v4.1-flash", supported_endpoint_types: ["openai", "anthropic"] },
    { model_name: "gemini-4-carbon", supported_endpoint_types: ["gemini", "openai"] },
  ];
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    requested.push({ url: target.href, headers: new Headers(init.headers) });
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: pricing });
    if (target.pathname === "/v1/models") return Response.json({ data: pricing.map(({ model_name }) => ({
      id: model_name, object: "model", created: 1626777600, owned_by: "custom",
    })) });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: {
    key: "sk-fixture", metadata: { site: "air", apiBase: "https://ps.air-outer.com/v1" },
  } });
  assert.equal(models["gpt-6.2-sol"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-6.2-sol"].api.url, "https://ps.air-outer.com/v1");
  assert.equal(models["claude-opus-5"].api.npm, "@ai-sdk/anthropic");
  assert.equal(models["claude-opus-5"].api.url, "https://ps.air-outer.com");
  assert.equal(models["deepseek-v4.1-flash"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["gemini-4-carbon"].api.npm, "@ai-sdk/openai-compatible");
  assert.ok(requested.some(r => r.url === "https://ps.air-outer.com/api/pricing"));
  assert.ok(requested.some(r => r.url === "https://ps.air-outer.com/v1/models"));
});

test("the live list alone leaves metadata for Magpie, not invented by the plugin", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const pricing = [
    { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
    { model_name: "deepseek-v4.1-flash", supported_endpoint_types: ["openai"] },
  ];
  globalThis.fetch = async url => {
    const target = new URL(url);
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: pricing });
    if (target.pathname === "/v1/models") return Response.json({ data: pricing.map(({ model_name }) => ({ id: model_name })) });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  for (const id of ["gpt-6.2-sol", "deepseek-v4.1-flash"]) {
    assert.equal(models[id].name, id);
    assert.equal(models[id].limit, undefined);
    assert.equal(models[id].capabilities, undefined);
    assert.equal(models[id].variants, undefined);
    assert.equal(models[id].temperature, undefined);
  }
});

test("an uncatalogued Anthropic-only model is routed through Anthropic, not the OpenAI-compatible default", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async url => {
    const target = new URL(url);
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "future-model", supported_endpoint_types: ["anthropic"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "future-model" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  assert.equal(models["future-model"].api.npm, "@ai-sdk/anthropic");
  assert.equal(models["future-model"].api.url, "https://agentrouter.org");
  assert.equal(models["future-model"].limit, undefined);
});

test("fallback is restricted to the current public pricing snapshot", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async url => {
    assert.equal(new URL(url).pathname, "/api/pricing");
    return Response.json({ success: true, data: PRICING_FALLBACK });
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: null });
  assert.deepEqual(Object.keys(models), PRICING_FALLBACK.map(m => m.model_name));
  assert.equal(models["gpt-6.2-sol"].name, "GPT-6.2 Sol");
  assert.equal(models["gpt-6.2-sol"].limit, undefined);
  assert.equal(models["gpt-6.2-sol"].capabilities, undefined);
  assert.equal(Object.hasOwn(models, "gpt-6-astra"), false);
});
