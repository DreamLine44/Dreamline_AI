import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Capability as C } from "../../src/ai/capabilities.js";
import { ErrorKind } from "../../src/ai/errors.js";
import { createAiRuntime } from "../../src/ai/index.js";
import { ModelStatus } from "../../src/ai/registry/ModelRegistry.js";
import { describeAiConfig, loadAiConfig } from "../../src/config/aiConfig.js";
import { sendJson, startFakeServer } from "../helpers/fakeProviderServer.js";

const GROQ_KEY = "gsk_runtime_test_key_123456";
const OR_KEY = "sk-or-v1-runtime-test-key";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq7sAAAAASUVORK5CYII=";

const modelsFile = {
  allowlist: ["groq:*", "openrouter:vendor/*", "unorouter:*:free", "ollama:*"],
  defaults: { general: "groq:chat-a", coding: "groq:ghost-model", providers: { groq: "chat-a" } },
  customProviders: [{ id: "ollama", displayName: "Ollama", baseUrl: "REPLACED" }],
  models: [
    { provider: "groq", id: "chat-a", capabilities: ["tool_calling", "coding"], tags: ["fast"] },
    { provider: "groq", id: "ghost-model", capabilities: ["tool_calling"] }
  ]
};

function fakeEverything({ openrouterStatus = 200, groqModelsStatus = 200 } = {}) {
  return startFakeServer((req, _q, res) => {
    if (req.path === "/openai/v1/models") {
      if (groqModelsStatus !== 200) return sendJson(res, groqModelsStatus, { error: { message: "temporarily unavailable" } });
      return sendJson(res, 200, { data: [{ id: "chat-a", active: true, context_window: 131072 }, { id: "chat-b", active: true, context_window: 8192 }, { id: "retired", active: false, context_window: 4096 }] });
    }
    if (req.path === "/openai/v1/chat/completions") return sendJson(res, 200, { id: "g1", choices: [{ message: { content: `groq:${req.body.model}` }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    if (req.path === "/api/v1/models") {
      if (openrouterStatus !== 200) return sendJson(res, openrouterStatus, { error: { message: "no" } });
      return sendJson(res, 200, { data: [{ id: "vendor/tools", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"], context_length: 64000 }, { id: "blocked/other", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: [] }] });
    }
    if (req.path === "/api/pricing/catalog") return sendJson(res, 200, { models: [
      { model_name: "vision-model:free", type: "text", chat: true, tags: ["Text", "Vision"] },
      { model_name: "fallback-model:free", type: "text", chat: true, tags: ["Text"] },
      { model_name: "paid-model", type: "text", chat: true, tags: ["Text"] },
      { model_name: "image-model:free", type: "image", chat: false, tags: ["Image"], supported_endpoint_types: ["image-generation"] }
    ] });
    if (req.path === "/unorouter/v1/models") return sendJson(res, 200, { data: [
      { id: "vision-model:free", supported_endpoint_types: ["openai"], context_length: 32000 },
      { id: "fallback-model:free", supported_endpoint_types: ["openai"], context_length: 32000 },
      { id: "paid-model", supported_endpoint_types: ["openai"], context_length: 32000 },
      { id: "image-model:free", supported_endpoint_types: ["image-generation"] }
    ] });
    if (req.path === "/unorouter/v1/chat/completions") return sendJson(res, 200, { id: "u1", choices: [{ message: { content: "UnoRouter response" }, finish_reason: "stop" }] });
    if (req.path === "/unorouter/v1/images/generations") return sendJson(res, 200, {
      data: [{ b64_json: PNG_BASE64, format: "png" }]
    });
    if (req.path === "/local/v1/models") return sendJson(res, 200, { data: [{ id: "llama-local" }] });
    return sendJson(res, 404, { error: { message: "unexpected path " + req.path } });
  });
}

function build(server, extraEnv = {}, runtimeOptions = {}) {
  const file = { ...modelsFile, customProviders: [{ id: "ollama", displayName: "Ollama", baseUrl: `${server.url}/local/v1` }] };
  const config = loadAiConfig(
    { GROQ_API_KEY: GROQ_KEY, GROQ_BASE_URL: `${server.url}/openai/v1`, OPENROUTER_API_KEY: OR_KEY, OPENROUTER_BASE_URL: `${server.url}/api/v1`, AI_MODELS_CONFIG_PATH: "/virtual/models.json", FREE_ONLY_MODE: "false", ...extraEnv },
    { readFileSync: () => JSON.stringify(file) }
  );
  return createAiRuntime({ config, ...runtimeOptions });
}

test("runtime: providers are registered, only credentialed ones are configured, nothing is verified before discovery", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server);
    assert.deepEqual(rt.providers.list().map((p) => p.id), ["groq", "gemini", "openrouter", "unorouter", "cloudflare", "ollama"]);
    assert.deepEqual(rt.providers.configured().map((p) => p.id), ["groq", "openrouter", "ollama"]);
    assert.equal(rt.models.get("groq:chat-a").status, ModelStatus.UNVERIFIED);
    assert.deepEqual(rt.models.find({ require: [C.TOOL_CALLING] }), [], "nothing is selectable until discovery has verified it");
    assert.equal(server.requests.length, 0, "creating the runtime makes no network calls");
  } finally {
    await server.close();
  }
});

test("runtime: the first AI request waits for provider model discovery before routing", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server);
    const result = await rt.service.generate({
      messages: [{ role: "user", content: "hello" }],
      userId: "user-1",
      requestId: "first-request"
    });

    assert.equal(result.model.ref, "groq:chat-a");
    const modelListIndex = server.requests.findIndex((request) => request.path === "/openai/v1/models");
    const completionIndex = server.requests.findIndex((request) => request.path === "/openai/v1/chat/completions");
    assert.ok(modelListIndex >= 0);
    assert.ok(completionIndex > modelListIndex, "discovery finishes before the first completion request");
  } finally {
    await server.close();
  }
});

test("runtime: failed discovery is not retried on every request but is retried after a short cooldown", async () => {
  const server = await fakeEverything({ groqModelsStatus: 503 });
  let now = Date.now();
  try {
    const rt = build(server, {}, { clock: { now: () => now } });
    await rt.ensureModelsReady();
    assert.equal(server.requests.filter((request) => request.path === "/openai/v1/models").length, 1);

    await rt.ensureModelsReady();
    assert.equal(server.requests.filter((request) => request.path === "/openai/v1/models").length, 1);

    now += 120_000;
    await rt.ensureModelsReady();
    assert.equal(server.requests.filter((request) => request.path === "/openai/v1/models").length, 2);
  } finally {
    await server.close();
  }
});

test("runtime: UnoRouter discovers free models, declares vision only from metadata, and sends bearer auth", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server, {
      UNOROUTER_API_KEY: "uno_runtime_secret",
      UNOROUTER_BASE_URL: `${server.url}/unorouter/v1`
    });
    const discovery = await rt.providers.discoverModels();
    assert.equal(discovery.find((result) => result.providerId === "unorouter").ok, true);
    assert.equal(rt.models.get("unorouter:vision-model:free").status, ModelStatus.AVAILABLE);
    assert.equal(rt.models.get("unorouter:fallback-model:free").status, ModelStatus.AVAILABLE);
    assert.equal(rt.models.get("unorouter:paid-model").status, ModelStatus.DISABLED);
    assert.equal(rt.models.get("unorouter:image-model:free").status, ModelStatus.AVAILABLE);
    assert.deepEqual(
      rt.models.find().filter((model) => model.providerId === "unorouter" && model.id.endsWith(":free")).map((model) => model.ref).sort(),
      ["unorouter:fallback-model:free", "unorouter:vision-model:free"]
    );
    assert.ok(rt.models.find({ require: [C.IMAGE_UNDERSTANDING] }).some((model) => model.ref === "unorouter:vision-model:free"));
    assert.equal(rt.models.get("unorouter:image-model:free").kind, "image_generation");

    const result = await rt.providers.get("unorouter").generate({
      model: "vision-model:free",
      messages: [{ role: "user", content: "hello" }]
    });
    assert.equal(result.text, "UnoRouter response");
    const generated = await rt.service.generateImage({ prompt: "A colorful landscape", userId: "user-1", requestId: "image-1" });
    assert.equal(generated.model.ref, "unorouter:image-model:free");
    assert.equal(generated.image.mimeType, "image/png");
    assert.equal(generated.image.data, PNG_BASE64);
    const imageRequest = server.requests.find((request) => request.path === "/unorouter/v1/images/generations");
    assert.equal(imageRequest.headers.authorization, "Bearer uno_runtime_secret");
    assert.equal(imageRequest.body.model, "image-model:free");
    assert.equal(imageRequest.body.size, "1024x1024");
    const usage = await rt.usage.history({ userId: "user-1", limit: 1 });
    assert.equal(usage[0].costSource, "unorouter_free_model");
    const chatRequest = server.requests.find((request) => request.path === "/unorouter/v1/chat/completions");
    assert.equal(chatRequest.headers.authorization, "Bearer uno_runtime_secret");
    const diagnostics = JSON.stringify([describeAiConfig(rt.config), rt.providers.describe()]);
    assert.ok(!diagnostics.includes("uno_runtime_secret"));
  } finally {
    await server.close();
  }
});

test("runtime: discovery verifies models, applies policy, merges operator config, and resolves defaults", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server);
    const results = await rt.providers.discoverModels();
    assert.deepEqual(results.map((r) => [r.providerId, r.ok]).sort(), [["groq", true], ["ollama", true], ["openrouter", true]]);

    const status = (ref) => rt.models.get(ref)?.status;
    assert.equal(status("groq:chat-a"), ModelStatus.AVAILABLE);
    assert.equal(status("groq:retired"), ModelStatus.UNAVAILABLE);
    assert.equal(status("groq:ghost-model"), ModelStatus.UNAVAILABLE, "configured but the provider does not list it");
    assert.equal(status("openrouter:vendor/tools"), ModelStatus.AVAILABLE);
    assert.equal(status("openrouter:blocked/other"), ModelStatus.DISABLED, "not on the allowlist");
    assert.equal(status("ollama:llama-local"), ModelStatus.AVAILABLE);

    const chatA = rt.models.get("groq:chat-a");
    assert.equal(chatA.capabilities[C.TOOL_CALLING], "configured", "Groq's list does not declare tools; the operator did");
    assert.equal(chatA.capabilities[C.LONG_CONTEXT], "declared");
    assert.equal(chatA.source, "both");

    assert.deepEqual(rt.models.find({ require: [C.TOOL_CALLING] }).map((m) => m.ref), ["groq:chat-a", "openrouter:vendor/tools"]);
    assert.equal(rt.models.getDefault({ slot: "general" }).ref, "groq:chat-a");
    assert.equal(rt.models.getDefault({ slot: "coding" }), null, "the coding default points at a model that no longer exists");
    assert.equal(rt.models.findReplacement("groq:ghost-model", { minConfidence: "assumed" })?.ref, "groq:chat-a");
  } finally {
    await server.close();
  }
});

test("runtime: calls go through the adapter chosen from the registry", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server);
    await rt.providers.discoverModels();
    const model = rt.models.getDefault({ slot: "general" });
    const out = await rt.providers.get(model.providerId).generate({ model: model.id, messages: [{ role: "user", content: "hi" }] });
    assert.equal(out.text, "groq:chat-a");
    assert.equal(out.usage.totalTokens, 2);
    assert.equal((await rt.providers.get("groq").ping()).ok, true);
  } finally {
    await server.close();
  }
});

test("runtime: a provider failing discovery is isolated; the others and their models are unaffected", async () => {
  const server = await fakeEverything({ openrouterStatus: 401 });
  try {
    const rt = build(server);
    const results = await rt.providers.discoverModels();
    assert.equal(results.find((r) => r.providerId === "openrouter").errorKind, ErrorKind.AUTH);
    assert.equal(rt.models.get("groq:chat-a").status, ModelStatus.AVAILABLE);
    assert.equal(rt.models.discoveryState("openrouter").state, "failed");
    const summary = rt.providers.describe();
    assert.equal(summary.find((p) => p.id === "openrouter").discovery.errorKind, "auth");
    assert.equal(summary.find((p) => p.id === "gemini").configured, false);
    assert.equal(summary.find((p) => p.id === "gemini").unconfiguredReason, "GEMINI_API_KEY is not set");
  } finally {
    await server.close();
  }
});

test("runtime: neither the safe config view nor the provider summary leaks a credential", async () => {
  const server = await fakeEverything();
  try {
    const rt = build(server);
    await rt.providers.discoverModels();
    const everything = JSON.stringify([describeAiConfig(rt.config), rt.providers.describe(), rt.models.list()]);
    for (const secret of [GROQ_KEY, OR_KEY]) assert.ok(!everything.includes(secret), "secret leaked into a diagnostic view");
  } finally {
    await server.close();
  }
});

test("runtime: with no credentials at all, everything is registered but nothing can be called", async () => {
  const rt = createAiRuntime({ config: loadAiConfig({}) });
  assert.equal(rt.providers.configured().length, 0);
  assert.deepEqual(await rt.providers.discoverModels(), []);
  assert.equal(rt.models.list().length, 0);
  assert.equal((await rt.providers.get("groq").ping()).ok, false);
});
