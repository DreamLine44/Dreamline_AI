import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Capability as C, Confidence, ModelKind } from "../../src/ai/capabilities.js";
import { ErrorKind, ProviderError } from "../../src/ai/errors.js";
import { makeModelDescriptor } from "../../src/ai/modelDescriptor.js";
import { ModelRegistry, ModelStatus } from "../../src/ai/registry/ModelRegistry.js";
import { ProviderRegistry } from "../../src/ai/registry/ProviderRegistry.js";

const D = Confidence.DECLARED;
const A = Confidence.ASSUMED;
const desc = (id, over = {}) => makeModelDescriptor({ id, contextWindow: 32000, capabilities: { [C.TEXT_GENERATION]: D, [C.STREAMING]: D }, ...over });

test("references split at the first colon (model ids may contain colons)", () => {
  assert.deepEqual(ModelRegistry.parseRef("openrouter:meta/llama:free"), { providerId: "openrouter", modelId: "meta/llama:free" });
  assert.equal(ModelRegistry.parseRef("nocolon"), null);
  assert.equal(ModelRegistry.parseRef(":x"), null);
  assert.equal(ModelRegistry.parseRef("x:"), null);
  assert.equal(ModelRegistry.ref("groq", "a:b"), "groq:a:b");
});

test("a configured model is 'unverified' until discovery confirms it - old config never keeps a model alive", () => {
  const r = new ModelRegistry();
  r.registerConfigured({ provider: "groq", id: "old-model", capabilities: [C.TOOL_CALLING] });
  assert.equal(r.get("groq:old-model").status, ModelStatus.UNVERIFIED);
  assert.deepEqual(r.find({ require: [C.TOOL_CALLING] }), [], "unverified models are not selectable by default");
  assert.equal(r.find({ require: [C.TOOL_CALLING], includeUnverified: true }).length, 1);

  r.applyDiscovery("groq", [desc("other-model")]);
  const gone = r.get("groq:old-model");
  assert.equal(gone.status, ModelStatus.UNAVAILABLE);
  assert.match(gone.statusReason, /not in the provider's model list/);
  assert.equal(r.get("groq:other-model").status, ModelStatus.AVAILABLE);
});

test("discovery marks models that disappear or are reported inactive as unavailable, and revives them when they return", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("groq", [desc("a"), desc("b")]);
  r.applyDiscovery("groq", [desc("a"), desc("b", { available: false })]);
  assert.equal(r.get("groq:b").status, ModelStatus.UNAVAILABLE);
  assert.match(r.get("groq:b").statusReason, /inactive/);
  r.applyDiscovery("groq", [desc("b")]);
  assert.equal(r.get("groq:a").status, ModelStatus.UNAVAILABLE);
  assert.equal(r.get("groq:b").status, ModelStatus.AVAILABLE);
});

test("a failed discovery changes no model status; it only records that verification failed", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("groq", [desc("a")]);
  r.markDiscoveryFailed("groq", ErrorKind.TIMEOUT);
  assert.equal(r.get("groq:a").status, ModelStatus.AVAILABLE);
  assert.equal(r.discoveryState("groq").state, "failed");
  assert.equal(r.discoveryState("groq").errorKind, ErrorKind.TIMEOUT);
  assert.ok(r.discoveryState("groq").lastOkAt);

  const fresh = new ModelRegistry();
  fresh.registerConfigured({ provider: "groq", id: "x" });
  fresh.markDiscoveryFailed("groq", ErrorKind.NETWORK);
  assert.equal(fresh.get("groq:x").status, ModelStatus.UNVERIFIED);
  assert.match(fresh.get("groq:x").statusReason, /discovery failed/);
  assert.equal(fresh.discoveryState("nobody").state, "never");
});

test("discovery of one provider never touches another provider's models", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("groq", [desc("a")]);
  r.applyDiscovery("gemini", [desc("g")]);
  r.applyDiscovery("groq", []);
  assert.equal(r.get("groq:a").status, ModelStatus.UNAVAILABLE);
  assert.equal(r.get("gemini:g").status, ModelStatus.AVAILABLE);
});

test("allowlist and blocklist disable models regardless of discovery", () => {
  const r = new ModelRegistry({ allowlist: ["groq:*", "openrouter:meta/*"], blocklist: ["groq:banned-*"] });
  r.applyDiscovery("groq", [desc("ok"), desc("banned-x")]);
  r.applyDiscovery("openrouter", [desc("meta/llama:free"), desc("other/model")]);
  r.applyDiscovery("gemini", [desc("g")]);
  const status = (ref) => r.get(ref).status;
  assert.equal(status("groq:ok"), ModelStatus.AVAILABLE);
  assert.equal(status("groq:banned-x"), ModelStatus.DISABLED);
  assert.equal(status("openrouter:meta/llama:free"), ModelStatus.AVAILABLE);
  assert.equal(status("openrouter:other/model"), ModelStatus.DISABLED);
  assert.equal(status("gemini:g"), ModelStatus.DISABLED);
  assert.deepEqual(r.find().map((m) => m.ref).sort(), ["groq:ok", "openrouter:meta/llama:free"]);
});

test("glob patterns treat regex characters literally", () => {
  const r = new ModelRegistry({ allowlist: ["groq:llama-3.1-*"] });
  r.applyDiscovery("groq", [desc("llama-3.1-8b"), desc("llama-3x1-8b")]);
  assert.equal(r.get("groq:llama-3.1-8b").status, ModelStatus.AVAILABLE);
  assert.equal(r.get("groq:llama-3x1-8b").status, ModelStatus.DISABLED);
});

test("operator config adds, and can exclude, capabilities; provider-declared values are the baseline", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("gemini", [desc("g1", { capabilities: { [C.TEXT_GENERATION]: D, [C.IMAGE_UNDERSTANDING]: A, [C.TOOL_CALLING]: A } })]);
  r.registerConfigured({ provider: "gemini", id: "g1", capabilities: [C.STRUCTURED_OUTPUT, C.CODING], excludeCapabilities: [C.IMAGE_UNDERSTANDING], tags: ["coding"], displayName: "My G1", contextWindow: 64000 });
  const m = r.get("gemini:g1");
  assert.equal(m.capabilities[C.STRUCTURED_OUTPUT], Confidence.CONFIGURED);
  assert.equal(m.capabilities[C.CODING], Confidence.CONFIGURED);
  assert.equal(m.capabilities[C.IMAGE_UNDERSTANDING], undefined, "excluded by the operator");
  assert.equal(m.capabilities[C.TOOL_CALLING], A);
  assert.equal(m.displayName, "My G1");
  assert.equal(m.contextWindow, 64000);
  assert.equal(m.source, "both");
  assert.deepEqual([...m.tags], ["coding"]);
});

test("find filters by capability, confidence, kind, context, provider, tags and exclusions", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("p1", [
    desc("strong", { contextWindow: 200000, capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } }),
    desc("guessy", { contextWindow: 16000, capabilities: { [C.TEXT_GENERATION]: A, [C.TOOL_CALLING]: A } }),
    desc("embedder", { kind: ModelKind.EMBEDDING, capabilities: { [C.EMBEDDINGS]: D } })
  ]);
  r.applyDiscovery("p2", [desc("plain")]);
  r.registerConfigured({ provider: "p2", id: "plain", tags: ["fast"] });

  assert.deepEqual(r.find({ require: [C.TOOL_CALLING] }).map((m) => m.ref), ["p1:guessy", "p1:strong"]);
  assert.deepEqual(r.find({ require: [C.TOOL_CALLING], minConfidence: Confidence.CONFIGURED }).map((m) => m.ref), ["p1:strong"], "assumed capabilities can be refused");
  assert.deepEqual(r.find({ require: [C.LONG_CONTEXT] }).map((m) => m.ref), ["p1:strong"]);
  assert.deepEqual(r.find({ minContextWindow: 100000 }).map((m) => m.ref), ["p1:strong"]);
  assert.deepEqual(r.find({ kinds: [ModelKind.EMBEDDING], require: [C.EMBEDDINGS] }).map((m) => m.ref), ["p1:embedder"]);
  assert.deepEqual(r.find({ providerIds: ["p2"] }).map((m) => m.ref), ["p2:plain"]);
  assert.deepEqual(r.find({ tags: ["fast"] }).map((m) => m.ref), ["p2:plain"]);
  assert.equal(r.find({ exclude: ["p1:strong", "p1:guessy", "p2:plain"] }).length, 0);
  assert.equal(r.find().some((m) => m.kind === ModelKind.EMBEDDING), false, "chat is the default kind");
});

test("defaults resolve only while the model is actually usable", () => {
  const r = new ModelRegistry({ defaults: { slots: { general: "groq:a", coding: "groq:missing" }, providers: { groq: "a" } } });
  r.registerConfigured({ provider: "groq", id: "a" });
  assert.equal(r.getDefault({ slot: "general" }), null, "unverified");
  assert.equal(r.getDefault({ slot: "general", includeUnverified: true }).ref, "groq:a");
  r.applyDiscovery("groq", [desc("a")]);
  assert.equal(r.getDefault({ slot: "general" }).ref, "groq:a");
  assert.equal(r.getDefault({ providerId: "groq" }).ref, "groq:a");
  assert.equal(r.getDefault({ slot: "coding" }), null);
  assert.equal(r.getDefault({ slot: "nope" }), null);
  assert.deepEqual(r.danglingDefaults(), ["groq:missing"]);
  r.applyDiscovery("groq", []);
  assert.equal(r.getDefault({ slot: "general" }), null, "the default model disappeared");
});

test("replacement keeps the kind, required capabilities and context size; prefers the same provider", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("p1", [
    desc("orig", { contextWindow: 100000, capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } }),
    desc("small", { contextWindow: 8000, capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } }),
    desc("no-tools", { contextWindow: 200000 }),
    desc("same-provider-ok", { contextWindow: 150000, capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } })
  ]);
  r.applyDiscovery("p2", [desc("other-ok", { contextWindow: 100000, capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } })]);
  assert.equal(r.findReplacement("p1:orig").ref, "p1:same-provider-ok", "same provider first, never one without tools or with less context");
  assert.equal(r.findReplacement("p1:orig", { exclude: ["p1:same-provider-ok"] }).ref, "p2:other-ok");
  assert.equal(r.findReplacement("p1:orig", { exclude: ["p1:same-provider-ok", "p2:other-ok"] }), null, "no compatible model means no replacement");
  assert.equal(r.findReplacement("p1:ghost"), null);
});

test("replacement never selects an assumed-only capability as if it were trusted", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("p1", [desc("orig", { capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: D } })]);
  r.applyDiscovery("p2", [desc("guess", { capabilities: { [C.TEXT_GENERATION]: D, [C.TOOL_CALLING]: A } })]);
  assert.equal(r.findReplacement("p1:orig"), null);
  assert.equal(r.findReplacement("p1:orig", { minConfidence: Confidence.ASSUMED }).ref, "p2:guess", "unless the caller deliberately relaxes the confidence requirement");
});

test("registry views are immutable snapshots", () => {
  const r = new ModelRegistry();
  r.applyDiscovery("p", [desc("a")]);
  const view = r.get("p:a");
  assert.ok(Object.isFrozen(view));
  assert.throws(() => { "use strict"; view.status = "available!"; });
  assert.ok(Object.isFrozen(view.capabilities));
});

/* --------------------------- provider registry ----------------------- */

const fakeProvider = (id, { configured = true, models = [], fail } = {}) => ({
  id,
  configured,
  describe: () => ({ id, configured }),
  listModels: async () => { if (fail) throw fail; return models; }
});
const quietLogger = () => { const calls = []; return { calls, info: (m, x) => calls.push(["info", m, x]), warn: (m, x) => calls.push(["warn", m, x]), error() {}, debug() {} }; };

test("provider registry: duplicate ids are rejected", () => {
  const reg = new ProviderRegistry({ models: new ModelRegistry() });
  reg.register(fakeProvider("a"));
  assert.throws(() => reg.register(fakeProvider("a")), /already registered/);
  assert.equal(reg.get("a").id, "a");
  assert.equal(reg.get("zzz"), null);
});

test("discovery: one failing provider does not stop the others, and unconfigured providers are skipped", async () => {
  const models = new ModelRegistry();
  const logger = quietLogger();
  const reg = new ProviderRegistry({ models, logger });
  reg.register(fakeProvider("good", { models: [desc("m1")] }));
  reg.register(fakeProvider("bad", { fail: new ProviderError({ kind: ErrorKind.AUTH, status: 401, message: "no" }) }));
  reg.register(fakeProvider("crash", { fail: new Error("boom") }));
  reg.register(fakeProvider("off", { configured: false, models: [desc("never")] }));

  const results = await reg.discoverModels();
  assert.deepEqual(results.map((r) => [r.providerId, r.ok]).sort(), [["bad", false], ["crash", false], ["good", true]]);
  assert.equal(results.find((r) => r.providerId === "bad").errorKind, ErrorKind.AUTH);
  assert.equal(results.find((r) => r.providerId === "crash").errorKind, ErrorKind.UNKNOWN);
  assert.equal(models.get("good:m1").status, ModelStatus.AVAILABLE);
  assert.equal(models.get("off:never"), null);
  assert.equal(models.discoveryState("bad").state, "failed");
  assert.equal(models.discoveryState("off").state, "never");
  assert.ok(logger.calls.some((c) => c[1] === "ai_provider_discovery_failed"));

  const only = await reg.discoverModels({ providerIds: ["good"] });
  assert.equal(only.length, 1);
  const summary = reg.describe();
  assert.equal(summary.find((p) => p.id === "bad").discovery.state, "failed");
});

test("discovery loop refreshes periodically and can be stopped", async () => {
  let calls = 0;
  const provider = {
    id: "loop",
    configured: true,
    describe: () => ({ id: "loop", configured: true }),
    listModels: async () => {
      calls += 1;
      return [desc("m")];
    }
  };
  const reg = new ProviderRegistry({ models: new ModelRegistry(), logger: quietLogger() });
  reg.register(provider);
  const loop = reg.startDiscoveryLoop({ intervalMs: 20, immediate: true });
  await loop.initial;
  await new Promise((resolve) => setTimeout(resolve, 55));
  loop.stop();
  const callsAtStop = calls;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(callsAtStop >= 2);
  assert.equal(calls, callsAtStop);
});
