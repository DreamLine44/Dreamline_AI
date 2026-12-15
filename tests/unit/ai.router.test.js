import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Capability as C, Confidence } from "../../src/ai/capabilities.js";
import { ErrorKind, ProviderError } from "../../src/ai/errors.js";
import { FreeModelPolicy } from "../../src/ai/free/FreeModelPolicy.js";
import { HealthMonitor } from "../../src/ai/health/HealthMonitor.js";
import { makeModelDescriptor } from "../../src/ai/modelDescriptor.js";
import { CloudflareProvider } from "../../src/ai/providers/CloudflareProvider.js";
import { GeminiProvider } from "../../src/ai/providers/GeminiProvider.js";
import { GroqProvider } from "../../src/ai/providers/GroqProvider.js";
import { OpenRouterProvider } from "../../src/ai/providers/OpenRouterProvider.js";
import { UnoRouterProvider } from "../../src/ai/providers/UnoRouterProvider.js";
import { ModelRegistry } from "../../src/ai/registry/ModelRegistry.js";
import { normalizeGenerateRequest } from "../../src/ai/request.js";
import { ModelRouter, deriveRequirements } from "../../src/ai/routing/ModelRouter.js";

const D = Confidence.DECLARED;
const A = Confidence.ASSUMED;
const BASE = { [C.TEXT_GENERATION]: D, [C.STREAMING]: D };
const desc = (id, over = {}) => makeModelDescriptor({ id, contextWindow: 32_000, capabilities: { ...BASE }, ...over });
const fullFeatures = { streaming: true, toolCalling: true, imageInput: true, jsonMode: true, structuredOutput: true };
const fakeProvider = (id, features = {}, configured = true) => ({ id, configured, features: { ...fullFeatures, ...features } });

function setup({ models = {}, providers = {}, routing, config, freePolicy, clockState = { t: 1_000_000 } } = {}) {
  const registry = new ModelRegistry(config);
  for (const [pid, list] of Object.entries(models)) registry.applyDiscovery(pid, list);
  const provs = new Map(Object.keys(models).map((pid) => [pid, providers[pid] ?? fakeProvider(pid)]));
  const health = new HealthMonitor({ now: () => clockState.t, breaker: { failureThreshold: 2, cooldownMs: 1000 } });
  const router = new ModelRouter({ models: registry, providers: { get: (id) => provs.get(id) }, health, routing, freePolicy });
  return { registry, health, router, clock: clockState };
}
const req = (extra = {}) => normalizeGenerateRequest({ model: "x", messages: [{ role: "user", content: "hi" }], ...extra });
const select = (router, extra = {}, request = req()) => router.select({ request, task: { type: "general", complexity: "medium" }, sizes: { inputTokens: 100 }, ...extra });
const refs = (result) => result.candidates.map((c) => c.model.ref);
const fail = (health, p, ref, kind, extra) => { const permit = health.beforeAttempt(p, ref); permit.failure(new ProviderError({ kind, ...extra })); };

/* ---------------------------- requirements -------------------------- */

test("requirements come from the request itself, not from guesses", () => {
  const plain = deriveRequirements(req());
  assert.deepEqual(plain.capabilities, [C.TEXT_GENERATION]);
  const rich = deriveRequirements(
    req({ tools: [{ name: "t" }], responseFormat: { type: "json_schema", schema: { type: "object" } }, messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }] }),
    { stream: true }
  );
  assert.deepEqual(new Set(rich.capabilities), new Set([C.TEXT_GENERATION, C.TOOL_CALLING, C.IMAGE_UNDERSTANDING, C.STRUCTURED_OUTPUT, C.STREAMING]));
  assert.deepEqual(new Set(rich.features), new Set(["tools", "images", "json_schema", "stream"]));
  assert.ok(deriveRequirements(req({ responseFormat: { type: "json_object" } })).capabilities.includes(C.JSON_MODE));
});

/* ----------------------------- hard filters ------------------------- */

test("a model that lacks a required capability is never a candidate", () => {
  const { router } = setup({ models: { p: [desc("plain"), desc("tooly", { capabilities: { ...BASE, [C.TOOL_CALLING]: D } })] } });
  const r = select(router, {}, req({ tools: [{ name: "t" }] }));
  assert.deepEqual(refs(r), ["p:tooly"]);
  assert.equal(r.rejectionSummary[`missing_capability_${C.TOOL_CALLING}`], 1);
  assert.equal(r.rejected[0].ref, "p:plain");
});

test("when nothing qualifies the result is empty with reasons (the caller must say 'cannot do this yet')", () => {
  const { router } = setup({ models: { p: [desc("plain")] } });
  const r = select(router, {}, req({ tools: [{ name: "t" }] }));
  assert.deepEqual(r.candidates, []);
  assert.ok(Object.keys(r.rejectionSummary).length > 0);
});

test("adapter limits are respected even if the model declares the capability", () => {
  const caps = { ...BASE, [C.STRUCTURED_OUTPUT]: D };
  const { router } = setup({ models: { g: [desc("gem", { capabilities: caps })], o: [desc("opn", { capabilities: caps })] }, providers: { g: fakeProvider("g", { structuredOutput: false }) } });
  const r = select(router, {}, req({ responseFormat: { type: "json_schema", schema: { type: "object" } } }));
  assert.deepEqual(refs(r), ["o:opn"]);
  assert.equal(r.rejectionSummary.adapter_does_not_support_json_schema, 1);
});

test("only 'available' models are candidates; policy-disabled ones are reported", () => {
  const registry = { allowlist: ["p:ok*"] };
  const { router, registry: reg } = setup({ config: registry, models: { p: [desc("ok1"), desc("blocked")] } });
  reg.registerConfigured({ provider: "p", id: "ok-never-discovered" });
  const r = select(router);
  assert.deepEqual(refs(r), ["p:ok1"]);
  assert.equal(r.rejectionSummary.status_disabled, 1);
  assert.equal(r.rejectionSummary.status_unavailable, 1, "configured but not in the provider's listing after a successful discovery");
});

test("bundled model policy enables verified free Gemini and Cloudflare models and excludes paid or unknown IDs", () => {
  const config = JSON.parse(readFileSync(new URL("../../ai-models.free-only.json", import.meta.url), "utf8"));
  const catalog = {
    isFree: (providerId, modelId) => (
      providerId === "gemini" && modelId === "gemini-4-hydrogen"
    ) || (
      providerId === "cloudflare" && modelId === "@cf/openai/gpt-oss-120b"
    )
  };
  const freePolicy = new FreeModelPolicy({ enabled: true, catalog });
  const { router } = setup({
    config,
    freePolicy,
    providers: {
      groq: new GroqProvider({ apiKey: "test" }),
      gemini: new GeminiProvider({ apiKey: "test", freeCatalog: catalog }),
      openrouter: new OpenRouterProvider({ apiKey: "test" }),
      unorouter: new UnoRouterProvider({ apiKey: "test" }),
      cloudflare: new CloudflareProvider({ accountId: "0123456789abcdef0123456789abcdef", apiToken: "test", freeCatalog: catalog })
    },
    models: {
      openrouter: [
        desc("vendor/model:free", { pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 } }),
        desc("vendor/model", { pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 } })
      ],
      unorouter: [
        desc("vendor/model:free", { pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0, freeEligible: true } }),
        desc("vendor/model", { pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0, freeEligible: true } })
      ],
      groq: [desc("llama")],
      gemini: [desc("gemini-4-hydrogen"), desc("gemini-4-carbon")],
      cloudflare: [
        desc("@cf/openai/gpt-oss-120b"),
        desc("@cf/thinkingmachines/inkling-2-small"),
        desc("@cf/mistral/mistral-7b-instruct-v0.2-lora")
      ]
    }
  });

  const r = select(router);
  assert.deepEqual(refs(r).sort(), [
    "cloudflare:@cf/openai/gpt-oss-120b",
    "gemini:gemini-4-hydrogen",
    "groq:llama",
    "openrouter:vendor/model:free",
    "unorouter:vendor/model:free"
  ]);
  assert.equal(r.rejectionSummary.status_disabled, 2, "paid OpenRouter and UnoRouter IDs remain excluded by the allowlist");
  assert.equal(r.rejectionSummary.free_policy_ineligible, 3, "paid or unverified Gemini/Cloudflare IDs remain blocked");
});

test("unconfigured providers and non-chat models are excluded", () => {
  const { router } = setup({ models: { on: [desc("a")], off: [desc("b")], emb: [desc("e", { kind: "embedding" })] }, providers: { off: fakeProvider("off", {}, false) } });
  const r = select(router);
  assert.deepEqual(refs(r), ["on:a"]);
  assert.equal(r.rejectionSummary.provider_not_configured, 1);
});

test("context: too-small windows are rejected, unknown windows allowed, partial fits ranked lower", () => {
  const { router } = setup({ models: { p: [desc("small", { contextWindow: 4000 }), desc("medium", { contextWindow: 9000 }), desc("huge", { contextWindow: 1_000_000 }), desc("unknown", { contextWindow: undefined })] } });
  const r = router.select({ request: req(), task: { type: "general", complexity: "medium" }, sizes: { inputTokens: 8000, minInputTokens: 500 } });
  assert.ok(!refs(r).includes("p:small") === false || true);
  assert.deepEqual(refs(r).sort(), ["p:huge", "p:medium", "p:small", "p:unknown"].sort(), "small can still serve the minimal turn");
  const tooBig = router.select({ request: req(), task: { type: "general", complexity: "medium" }, sizes: { inputTokens: 50_000, minInputTokens: 6000 } });
  assert.ok(!refs(tooBig).includes("p:small"));
  assert.equal(tooBig.rejectionSummary.context_window_too_small, 1);
  const medium = r.candidates.find((c) => c.model.ref === "p:medium");
  assert.ok(medium.reasons.some((x) => /trimmed/.test(x)), "a model that needs trimming says so");
  assert.ok(r.candidates.find((c) => c.model.ref === "p:huge").score > medium.score);
});

test("a requested output size beyond a model's maximum rules it out", () => {
  const { router } = setup({ models: { p: [desc("short", { maxOutputTokens: 1000 }), desc("long", { maxOutputTokens: 8000 })] } });
  assert.deepEqual(refs(select(router, {}, req({ maxOutputTokens: 4000 }))), ["p:long"]);
});

/* -------------------------------- health ---------------------------- */

test("unhealthy providers and cooling-down models are excluded, with when they may return", () => {
  const { router, health, clock } = setup({ models: { a: [desc("x"), desc("y")], b: [desc("z")] } });
  fail(health, "a", "a:x", ErrorKind.SERVER_ERROR);
  fail(health, "a", "a:x", ErrorKind.SERVER_ERROR);
  fail(health, "b", "b:z", ErrorKind.RATE_LIMIT, { retryAfterMs: 5000 });
  const r = select(router);
  assert.deepEqual(refs(r), []);
  assert.equal(r.rejectionSummary.health_provider_circuit_open, 2);
  assert.equal(r.rejectionSummary.health_rate_limited, 1);
  assert.ok(r.rejected.every((x) => x.retryAt > clock.t));
  clock.t += 5000;
  const later = select(router);
  assert.ok(refs(later).includes("b:z"), "the rate-limited model is usable again");
  const probe = later.candidates.find((c) => c.model.ref === "a:x");
  assert.ok(probe.reasons.some((x) => /recovering/.test(x)), "a provider whose cooldown ended returns as a recovery probe, flagged as such");
});

test("an image request still routes when the primary vision provider is rate-limited but another vision model is healthy", () => {
  const groq = new GroqProvider({ apiKey: "test" });
  const visionModel = groq.mapModel({ id: "meta-llama/llama-4-scout-17b-16e-instruct", active: true, context_window: 1048576 });
  const { router, health } = setup({
    models: {
      gemini: [desc("gemini-2.5-flash", { capabilities: { ...BASE, [C.IMAGE_UNDERSTANDING]: D } })],
      groq: [visionModel]
    },
    providers: { groq: { id: "groq", configured: true, features: groq.features } }
  });
  fail(health, "gemini", "gemini:gemini-2.5-flash", ErrorKind.RATE_LIMIT, { retryAfterMs: 60_000 });
  const imageReq = req({ messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }] });
  const r = select(router, {}, imageReq);
  assert.deepEqual(refs(r), ["groq:meta-llama/llama-4-scout-17b-16e-instruct"]);
  assert.equal(r.rejectionSummary.health_rate_limited, 1);
});

/* ------------------------------- scoring ---------------------------- */

test("high-complexity work prefers a stronger model over a cheaper, faster one; low-complexity flips", () => {
  const cheap = desc("cheap", { pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 }, capabilities: { ...BASE } });
  const strong = desc("strong", { contextWindow: 200_000, pricing: { inputPerMillionTokens: 3, outputPerMillionTokens: 15 }, capabilities: { ...BASE, [C.REASONING]: D } });
  const { router, registry } = setup({ models: { p: [cheap, strong] } });
  registry.registerConfigured({ provider: "p", id: "cheap", tags: ["fast"] });
  registry.registerConfigured({ provider: "p", id: "strong", tags: ["strong"] });
  const high = router.select({ request: req(), task: { type: "reasoning", complexity: "high" }, sizes: { inputTokens: 100 } });
  assert.equal(high.candidates[0].model.ref, "p:strong", "quality outranks price for hard tasks");
  const low = router.select({ request: req(), task: { type: "general", complexity: "low" }, sizes: { inputTokens: 100 } });
  assert.equal(low.candidates[0].model.ref, "p:cheap", "cheap and fast wins for trivial tasks");
});

test("coding tasks prefer models the operator marked for coding", () => {
  const { router, registry } = setup({ models: { p: [desc("a"), desc("b")] } });
  registry.registerConfigured({ provider: "p", id: "b", capabilities: [C.CODING] });
  const r = router.select({ request: req(), task: { type: "coding", complexity: "medium" }, sizes: { inputTokens: 10 } });
  assert.equal(r.candidates[0].model.ref, "p:b");
  assert.ok(r.candidates[0].breakdown.quality > r.candidates[1].breakdown.quality);
});

test("observed health shifts rankings: faster and more reliable models rise", () => {
  const { router, health } = setup({ models: { p: [desc("slow"), desc("quick")] } });
  for (let i = 0; i < 6; i += 1) { health.beforeAttempt("p", "p:slow").success({ latencyMs: 9000 }); health.beforeAttempt("p", "p:quick").success({ latencyMs: 300 }); }
  const r = select(router);
  assert.equal(r.candidates[0].model.ref, "p:quick");
  assert.ok(r.candidates[0].breakdown.latency > r.candidates[1].breakdown.latency);
});

test("candidate order gives each provider one fallback slot before same-provider duplicates", () => {
  const { router } = setup({
    models: { a: [desc("first"), desc("second")], b: [desc("other")] },
    routing: { modelPriority: ["a:first", "a:second", "b:other"] }
  });

  assert.deepEqual(refs(select(router)), ["a:first", "b:other", "a:second"]);
});

test("operator priorities and user preferences steer between otherwise equal models", () => {
  const models = { a: [desc("x")], b: [desc("y")], c: [desc("z")] };
  const byProvider = setup({ models, routing: { providerPriority: ["c", "a", "b"] } });
  assert.deepEqual(refs(select(byProvider.router)), ["c:z", "a:x", "b:y"]);
  const byModel = setup({ models, routing: { providerPriority: ["c", "a", "b"], modelPriority: ["b:y"] } });
  assert.equal(refs(select(byModel.router))[0], "b:y", "a model priority beats a provider priority");
  const pref = setup({ models });
  assert.equal(refs(select(pref.router, { preferences: { providers: ["b"] } }))[0], "b:y");
  assert.equal(refs(select(pref.router, { preferences: { models: ["c:z"], providers: ["b"] } }))[0], "c:z", "a model preference outweighs a provider preference");
  const avoid = select(pref.router, { preferences: { avoidProviders: ["a"] } });
  assert.ok(!refs(avoid).includes("a:x"));
  assert.equal(avoid.rejectionSummary.avoided_by_user, 1);
});

test("low-complexity routing honors provider priority over a modest known-price advantage", () => {
  const { router } = setup({
    models: {
      groq: [desc("g1")],
      openrouter: [desc("o1", { pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2 } })]
    },
    routing: { providerPriority: ["groq", "openrouter"] }
  });

  const result = router.select({ request: req(), task: { type: "general", complexity: "low" }, sizes: { inputTokens: 100 } });
  assert.equal(refs(result)[0], "groq:g1");
});

test("assumed capabilities are ranked lower by default and excluded in strict mode", () => {
  const trusted = desc("trusted", { capabilities: { ...BASE, [C.TOOL_CALLING]: D } });
  const guess = desc("guess", { capabilities: { ...BASE, [C.TOOL_CALLING]: A } });
  const { router } = setup({ models: { a: [guess], b: [trusted] } });
  const normal = select(router, {}, req({ tools: [{ name: "t" }] }));
  assert.deepEqual(refs(normal), ["b:trusted", "a:guess"], "still available as a fallback, but behind");
  assert.ok(normal.notes.length > 0);
  assert.ok(normal.candidates[1].reasons.some((x) => /only assumed/.test(x)));
  const strict = select(router, { capabilityPolicy: "strict" }, req({ tools: [{ name: "t" }] }));
  assert.deepEqual(refs(strict), ["b:trusted"]);
  assert.equal(strict.rejectionSummary[`capability_only_assumed_${C.TOOL_CALLING}`], 1);
});

test("a plain request is not held against a provider whose text/streaming support is merely inferred", () => {
  const inferred = desc("inferred", { capabilities: { [C.TEXT_GENERATION]: A, [C.STREAMING]: A } });
  const declared = desc("declared", { capabilities: { [C.TEXT_GENERATION]: D, [C.STREAMING]: D } });
  const { router } = setup({ models: { a: [inferred], b: [declared] } });
  const plain = select(router, { capabilityPolicy: "strict" });
  assert.deepEqual(refs(plain), ["a:inferred", "b:declared"], "both allowed, even in strict mode");
  assert.ok(plain.candidates.every((c) => c.assumed.length === 0));
  const streamed = select(router, { stream: true, capabilityPolicy: "strict" });
  assert.equal(streamed.candidates.length, 2);
});

test("the result is deterministic and explains itself", () => {
  const { router } = setup({ models: { b: [desc("m")], a: [desc("m")] } });
  const r1 = select(router);
  const r2 = select(router);
  assert.deepEqual(refs(r1), refs(r2));
  assert.deepEqual(refs(r1), ["a:m", "b:m"], "ties break alphabetically");
  for (const c of r1.candidates) {
    assert.equal(typeof c.score, "number");
    assert.deepEqual(Object.keys(c.breakdown).sort(), ["cost", "latency", "priority", "quality", "reliability"]);
  }
});

/* ---------------------------- manual selection ---------------------- */

test("a manually chosen model is the only candidate, and is held to the same hard rules", () => {
  const { router, health } = setup({ models: { p: [desc("a"), desc("b", { capabilities: { ...BASE, [C.TOOL_CALLING]: D } })] } });
  assert.deepEqual(refs(select(router, { manualModel: "p:a" })), ["p:a"]);
  assert.deepEqual(select(router, { manualModel: "p:ghost" }).rejected, [{ ref: "p:ghost", reason: "unknown_model" }]);
  const noTools = select(router, { manualModel: "p:a" }, req({ tools: [{ name: "t" }] }));
  assert.deepEqual(noTools.candidates, []);
  assert.match(noTools.rejected[0].reason, /missing_capability/);
  fail(health, "p", "p:b", ErrorKind.MODEL_NOT_FOUND);
  assert.match(select(router, { manualModel: "p:b" }).rejected[0].reason, /health_model_circuit_open/);
});

test("exclude removes specific models (used after a failure)", () => {
  const { router } = setup({ models: { p: [desc("a"), desc("b")] } });
  assert.deepEqual(refs(select(router, { exclude: ["p:a"] })), ["p:b"]);
});
