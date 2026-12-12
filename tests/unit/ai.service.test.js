import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors/AppError.js";
import { KEYS, baseModelsFile, chunk, completion, fail, finish, hello, lastUsage, makeWorld, ok, sse } from "../helpers/aiWorld.js";
import { collect, rejection, sendJson, sleep, startSse, writeSse } from "../helpers/fakeProviderServer.js";

async function inWorld(options, fn) {
  const world = await makeWorld(options);
  try {
    return await fn(world);
  } finally {
    await world.close();
  }
}
const toolCall = (name, args) => [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }];

/* ------------------------------ happy path ---------------------------- */

test("a simple request is routed, answered, verified and accounted for", async () => {
  await inWorld({}, async ({ service, store, counts }) => {
    const out = await service.generate(hello());
    assert.equal(out.text, "groq says hi");
    assert.equal(out.model.ref, "groq:g1");
    assert.equal(out.finishReason, "stop");
    assert.deepEqual({ i: out.usage.inputTokens, o: out.usage.outputTokens, s: out.usage.source }, { i: 10, o: 5, s: "provider" });
    assert.deepEqual(out.cost, { usd: null, source: "unknown" }, "Groq publishes no prices, so cost is unknown, not zero");
    assert.equal(out.routing.fallbackUsed, false);
    assert.equal(out.routing.task.source, "heuristic");
    assert.deepEqual(out.routing.attempts.map((a) => a.outcome), ["success"]);
    assert.equal(out.requestId, "req-1");
    assert.deepEqual(counts, { groq: 1, openrouter: 0, gemini: 0 });

    const rec = await lastUsage(store);
    assert.deepEqual({ p: rec.providerId, m: rec.model, st: rec.status, tok: rec.totalTokens, src: rec.usageSource, fb: rec.fallbackUsed, n: rec.attemptCount, stream: rec.stream }, { p: "groq", m: "g1", st: "success", tok: 15, src: "provider", fb: false, n: 1, stream: false });
    assert.equal(rec.requestId, "req-1");
  });
});

test("routing preflight chooses capable model candidates without calling a model and can guide the final fallback order", async () => {
  await inWorld({}, async ({ service, counts, b }) => {
    const plan = await service.preflight(hello());
    assert.equal(plan.candidateRefs[0], "groq:g1");
    assert.deepEqual(counts, { groq: 0, openrouter: 0, gemini: 0 });

    b.openrouter.chat = ok("planned provider answered");
    const answer = await service.generate(hello({
      routingPlan: { candidateRefs: ["openrouter:o1", "groq:g1"] }
    }));
    assert.equal(answer.model.ref, "openrouter:o1");
    assert.deepEqual(counts, { groq: 0, openrouter: 1, gemini: 0 });
  });
});

test("the service supplies truthful application and selected-model identity after caller system messages", async () => {
  await inWorld({}, async ({ service, server }) => {
    await service.generate(hello({
      messages: [
        { role: "system", content: "Use a friendly tone." },
        { role: "user", content: "What model are you?" }
      ]
    }));

    const sent = server.requests.find((r) => r.path.endsWith("/chat/completions")).body.messages;
    assert.deepEqual(sent.slice(0, 3).map((message) => message.role), ["system", "system", "user"]);
    assert.equal(sent[0].content, "Use a friendly tone.");
    assert.match(sent[1].content, /You are DreamLine AI/);
    assert.match(sent[1].content, /answer directly that you are DreamLine AI/);
    assert.match(sent[1].content, /Do not say you have no name/);
    assert.match(sent[1].content, /Reply in English unless the user explicitly asks for another language/);
    assert.match(sent[1].content, /do not infer a language change from names, location, quoted text, or source material/);
    assert.match(sent[1].content, /ask one focused clarifying question/);
    assert.match(sent[1].content, /Do not dismiss a request as invalid merely because it is unfamiliar/);
    assert.match(sent[1].content, /Continue honoring applicable enabled modes and preferences until the user turns them off/);
    assert.match(sent[1].content, /adapt detail, examples, and structure to the request/);
    assert.match(sent[1].content, /groq:g1/);
    assert.match(sent[1].content, /invent another personal name/);
    assert.equal(sent[2].content, "What model are you?");
  });
});

test("when the provider reports no usage, the numbers are estimates and are labelled as such everywhere", async () => {
  await inWorld({}, async ({ service, b, store }) => {
    b.groq.chat = ok("a reply of some length", { usage: null });
    const out = await service.generate(hello());
    assert.equal(out.usage.source, "estimated");
    assert.ok(out.usage.inputTokens > 0 && out.usage.outputTokens > 0);
    assert.equal((await lastUsage(store)).usageSource, "estimated");
  });
});

test("cost is estimated only from provider-published prices", async () => {
  await inWorld({ use: ["openrouter"] }, async ({ service, b }) => {
    b.openrouter.chat = ok("hi", { usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } });
    const out = await service.generate(hello());
    assert.equal(out.model.ref, "openrouter:o1");
    assert.deepEqual(out.cost, { usd: 0.002, source: "estimated_from_provider_pricing" });
  });
});

/* ---------------------------- failover scenarios ---------------------- */

test("a failing provider is retried, then the request fails over - with the whole story recorded", async () => {
  await inWorld({}, async ({ service, b, counts, store, runtime }) => {
    b.groq.chat = fail(500, "internal error");
    const out = await service.generate(hello());
    assert.equal(out.text, "openrouter says hi");
    assert.equal(out.model.ref, "openrouter:o1");
    assert.equal(out.routing.fallbackUsed, true);
    assert.deepEqual(out.routing.attempts.map((a) => [a.providerId, a.outcome, a.errorKind]), [["groq", "failed", "server_error"], ["groq", "failed", "server_error"], ["openrouter", "success", undefined]]);
    assert.deepEqual(counts, { groq: 2, openrouter: 1, gemini: 0 });
    const rec = await lastUsage(store);
    assert.deepEqual({ fb: rec.fallbackUsed, n: rec.attemptCount, p: rec.providerId }, { fb: true, n: 3, p: "openrouter" });
    assert.equal(runtime.health.snapshot().providers.groq.window.serverErrors, 2);
  });
});

test("a short Retry-After is waited out on the same model - no fail-over needed", async () => {
  await inWorld({}, async ({ service, b, counts }) => {
    b.groq.chat = (r, q, res, n) => (n === 1 ? fail(429, "Rate limit reached", { "retry-after": "0" })(r, q, res) : ok("recovered")(r, q, res));
    const out = await service.generate(hello());
    assert.equal(out.text, "recovered");
    assert.equal(out.routing.fallbackUsed, false);
    assert.deepEqual(counts, { groq: 2, openrouter: 0, gemini: 0 });
  });
});

test("a long Retry-After fails over immediately", async () => {
  await inWorld({}, async ({ service, b, counts }) => {
    b.groq.chat = fail(429, "Rate limit reached", { "retry-after": "3600" });
    const t0 = Date.now();
    const out = await service.generate(hello());
    assert.equal(out.model.providerId, "openrouter");
    assert.deepEqual(counts, { groq: 1, openrouter: 1, gemini: 0 });
    assert.ok(Date.now() - t0 < 1500, "no stalling");
  });
});

test("after an auth failure the provider's circuit is open: later requests do not even call it", async () => {
  await inWorld({}, async ({ service, b, counts, runtime }) => {
    b.groq.chat = fail(401, "Invalid API Key");
    await service.generate(hello());
    assert.equal(counts.groq, 1);
    const second = await service.generate(hello());
    assert.equal(second.model.providerId, "openrouter");
    assert.equal(counts.groq, 1, "groq was not contacted again");
    assert.equal(runtime.health.snapshot().providers.groq.state, "open");
    assert.equal(runtime.health.snapshot().providers.groq.breaker.reason, "auth");
  });
});

test("when every provider fails the error is honest, bounded, secret-free and recorded", async () => {
  await inWorld({}, async ({ service, b, counts, store }) => {
    b.groq.chat = fail(500, `boom ${KEYS.groq}`);
    b.openrouter.chat = fail(503, "overloaded");
    const err = await rejection(service.generate(hello()));
    assert.ok(err instanceof AppError);
    assert.deepEqual({ s: err.statusCode, c: err.code }, { s: 503, c: "AI_PROVIDERS_UNAVAILABLE" });
    assert.equal(err.details.reason, "candidates_exhausted");
    assert.equal(err.details.attempts.length, 4);
    assert.equal(counts.groq + counts.openrouter, 4, "bounded: no endless retrying");
    const everything = JSON.stringify(err.details) + err.message;
    for (const key of Object.values(KEYS)) assert.ok(!everything.includes(key), "no credential in the error");
    const rec = await lastUsage(store);
    assert.deepEqual({ st: rec.status, k: rec.errorKind, n: rec.attemptCount }, { st: "failed", k: "server_error", n: 4 });
  });
});

test("a provider-specific invalid request falls back to another provider", async () => {
  await inWorld({}, async ({ service, b, counts }) => {
    b.groq.chat = fail(400, "unsupported parameter 'seed'");
    const result = await service.generate(hello());
    assert.equal(result.text, "openrouter says hi");
    assert.equal(result.routing.fallbackUsed, true);
    assert.equal(counts.groq, 1);
    assert.equal(counts.openrouter, 1);
  });
});

test("blocked content is reported as 422 and not retried elsewhere", async () => {
  await inWorld({ use: ["gemini"] }, async ({ service, b, counts, store }) => {
    b.gemini.chat = (_r, _q, res) => sendJson(res, 200, { promptFeedback: { blockReason: "SAFETY" } });
    const err = await rejection(service.generate(hello()));
    assert.deepEqual({ s: err.statusCode, c: err.code }, { s: 422, c: "CONTENT_FILTERED" });
    assert.equal(counts.gemini, 1);
    assert.equal((await lastUsage(store)).errorKind, "content_filtered");
  });
});

/* ------------------------------ no suitable model --------------------- */

test("if no model has the needed capability, the answer is a clear 'cannot do this', not a wrong model", async () => {
  const file = { routing: { providerPriority: ["groq"] }, models: [{ provider: "groq", id: "g1", capabilities: ["text_generation", "streaming"] }] };
  await inWorld({ use: ["groq"], modelsFile: file }, async ({ service, counts }) => {
    const err = await rejection(service.generate(hello({ tools: [{ name: "lookup" }] })));
    assert.deepEqual({ s: err.statusCode, c: err.code, temp: err.details.temporary }, { s: 503, c: "NO_SUITABLE_MODEL", temp: false });
    assert.ok(err.details.required.includes("tool_calling"));
    assert.equal(err.details.reasons.missing_capability_tool_calling, 1);
    assert.equal(counts.groq, 0, "no provider call was made");
  });
});

test("if the only capable provider is temporarily down, the error says so and when to retry", async () => {
  await inWorld({ use: ["groq"] }, async ({ service, b }) => {
    b.groq.chat = fail(401, "bad key");
    await rejection(service.generate(hello()));
    const err = await rejection(service.generate(hello()));
    assert.equal(err.code, "NO_SUITABLE_MODEL");
    assert.equal(err.details.temporary, true);
    assert.ok(new Date(err.details.retryAt) > new Date());
    assert.equal(err.details.reasons.health_provider_circuit_open, 1);
  });
});

/* ------------------------- capabilities & verification ----------------- */

test("tool requests only go to models that can call tools, and tool calls come back parsed", async () => {
  const file = { routing: { providerPriority: ["groq", "openrouter"] }, models: [{ provider: "groq", id: "g1", capabilities: ["text_generation", "streaming"] }] };
  await inWorld({ modelsFile: file }, async ({ service, b, counts, server }) => {
    b.openrouter.chat = ok(null, { toolCalls: toolCall("lookup", { q: "x" }) });
    const out = await service.generate(hello({ tools: [{ name: "lookup", parameters: { type: "object", required: ["q"], properties: { q: { type: "string" } } } }] }));
    assert.equal(out.model.providerId, "openrouter");
    assert.equal(out.finishReason, "tool_calls");
    assert.deepEqual(out.toolCalls[0].arguments, { q: "x" });
    assert.equal(counts.groq, 0);
    assert.equal(server.requests.find((r) => r.path.endsWith("/chat/completions")).body.tools[0].function.name, "lookup");
  });
});

test("answers that fail verification are retried and then failed over, never returned as good", async () => {
  await inWorld({}, async ({ service, b, counts }) => {
    b.groq.chat = ok("this is definitely not JSON");
    b.openrouter.chat = ok('{"answer":42}');
    const out = await service.generate(hello({ responseFormat: { type: "json_object" } }));
    assert.equal(out.text, '{"answer":42}');
    assert.equal(out.model.providerId, "openrouter");
    assert.deepEqual(out.routing.attempts.filter((a) => a.providerId === "groq").map((a) => a.errorKind), ["invalid_response", "invalid_response"]);
    assert.equal(counts.groq, 2);
  });
});

test("an empty answer and a call to an unknown tool are also verification failures", async () => {
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = ok("");
    assert.equal((await service.generate(hello())).model.providerId, "openrouter");
  });
  await inWorld({}, async ({ service, b }) => {
    const tools = [{ name: "lookup", parameters: { type: "object", required: ["q"] } }];
    b.groq.chat = ok(null, { toolCalls: toolCall("does_not_exist", {}) });
    b.openrouter.chat = ok(null, { toolCalls: toolCall("lookup", { q: "ok" }) });
    const out = await service.generate(hello({ tools }));
    assert.equal(out.model.providerId, "openrouter");
    assert.deepEqual(out.toolCalls[0].arguments, { q: "ok" });
  });
  await inWorld({}, async ({ service, b }) => {
    const tools = [{ name: "lookup", parameters: { type: "object", required: ["q"] } }];
    b.groq.chat = ok(null, { toolCalls: toolCall("lookup", {}) });
    b.openrouter.chat = ok(null, { toolCalls: toolCall("lookup", { q: "ok" }) });
    assert.equal((await service.generate(hello({ tools }))).model.providerId, "openrouter", "missing required argument");
  });
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = ok("cut off", { finish: "length" });
    assert.equal((await service.generate(hello({ responseFormat: { type: "json_object" } }))).finishReason, "length", "a truncated answer is reported as truncated, not as invalid JSON");
  });
});

test("verification can be switched off for callers that want the raw answer", async () => {
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = ok("not json");
    assert.equal((await service.generate(hello({ responseFormat: { type: "json_object" }, verify: false }))).text, "not json");
  });
});

/* -------------------------------- context ------------------------------ */

test("long histories are trimmed to the chosen model's window and the caller is told", async () => {
  const small = [{ id: "g1", active: true, context_window: 4096 }];
  await inWorld({ use: ["groq"], groqModels: small }, async ({ service, server }) => {
    const history = [];
    for (let i = 0; i < 30; i += 1) history.push({ role: i % 2 ? "assistant" : "user", content: `message ${i} ${"x".repeat(800)}` });
    history.push({ role: "user", content: "the final question" });
    const out = await service.generate(hello({ messages: history }));
    const sent = server.requests.find((r) => r.path.endsWith("/chat/completions")).body.messages;
    assert.ok(sent.length < history.length);
    assert.equal(sent.at(-1).content, "the final question");
    assert.deepEqual(sent.slice(0, 2).map((message) => message.role), ["system", "user"]);
    assert.match(sent[0].content, /DreamLine AI/);
    assert.equal(out.routing.context.trimmedMessages, history.length + 1 - sent.length);
    assert.ok(out.routing.context.trimmedMessages > 0);
  });
});

test("a single message too big for every model is refused up front, not sent to fail", async () => {
  const small = [{ id: "g1", active: true, context_window: 4096 }];
  await inWorld({ use: ["groq"], groqModels: small }, async ({ service, counts }) => {
    const err = await rejection(service.generate(hello({ messages: [{ role: "user", content: "y".repeat(24_000) }] })));
    assert.equal(err.code, "NO_SUITABLE_MODEL");
    assert.equal(err.details.reasons.context_window_too_small, 1);
    assert.equal(counts.groq, 0);
  });
});

/* ------------------------------ manual selection ---------------------- */

test("manual model choice needs authorisation, and unknown or unsuitable models are explained", async () => {
  await inWorld({}, async ({ service, counts }) => {
    const denied = await rejection(service.generate(hello({ manualModel: "openrouter:o1" })));
    assert.deepEqual({ s: denied.statusCode, c: denied.code }, { s: 403, c: "MODEL_SELECTION_FORBIDDEN" });
    assert.equal(counts.openrouter, 0);

    const auth = { manualModelSelection: true };
    const out = await service.generate(hello({ manualModel: "openrouter:o1", authorization: auth }));
    assert.equal(out.model.ref, "openrouter:o1");
    assert.equal(counts.groq, 0);

    assert.equal((await rejection(service.generate(hello({ manualModel: "groq:nope", authorization: auth })))).code, "AI_MODEL_NOT_FOUND");
    const noTools = { ...baseModelsFile(), models: [{ provider: "groq", id: "g1", capabilities: ["text_generation"] }] };
    await inWorld({ modelsFile: noTools }, async ({ service: s2 }) => {
      const unsuitable = await rejection(s2.generate(hello({ manualModel: "groq:g1", authorization: auth, tools: [{ name: "t" }] })));
      assert.deepEqual({ s: unsuitable.statusCode, c: unsuitable.code }, { s: 409, c: "MODEL_NOT_SUITABLE" });
    });
  });
});

test("a manually pinned model is never silently replaced by another model", async () => {
  await inWorld({}, async ({ service, b, counts }) => {
    b.groq.chat = fail(500);
    const auth = { manualModelSelection: true };
    const err = await rejection(service.generate(hello({ manualModel: "groq:g1", authorization: auth })));
    assert.equal(err.code, "AI_PROVIDERS_UNAVAILABLE");
    assert.equal(err.details.reason, "pinned_model_failed");
    assert.equal(counts.openrouter, 0, "the other provider was never contacted");
    assert.equal(counts.groq, 2, "the pinned model itself is still retried once");
    // Even with fallback allowed, a pinned request has exactly one candidate: there is nothing to fall back to.
    const again = await rejection(service.generate(hello({ manualModel: "groq:g1", authorization: auth, fallback: true })));
    assert.equal(again.details.reason, "candidates_exhausted");
    assert.equal(counts.openrouter, 0);
  });
});

test("user preferences steer between equal providers", async () => {
  await inWorld({}, async ({ service }) => {
    assert.equal((await service.generate(hello())).model.providerId, "groq");
    assert.equal((await service.generate(hello({ preferences: { providers: ["openrouter"] } }))).model.providerId, "openrouter");
    assert.equal((await service.generate(hello({ preferences: { avoidProviders: ["groq"] } }))).model.providerId, "openrouter");
  });
});

/* ------------------------------- limits ------------------------------- */

test("per-user limits warn near the limit and then block before any provider is called", async () => {
  await inWorld({ env: { AI_USER_DAILY_TOKEN_LIMIT: "100" } }, async ({ service, runtime, counts }) => {
    const first = await service.generate(hello());
    assert.deepEqual(first.warnings, []);
    await runtime.usage.record({ userId: "u1", providerId: "groq", model: "g1", status: "success", totalTokens: 70, usageSource: "provider", estimatedCostUsd: null });
    const near = await service.generate(hello());
    assert.equal(near.warnings[0].type, "usage_limit_approaching");
    const callsBefore = counts.groq;
    const err = await rejection(service.generate(hello()));
    assert.deepEqual({ s: err.statusCode, c: err.code, l: err.details.limit }, { s: 429, c: "USAGE_LIMIT_EXCEEDED", l: "daily_tokens" });
    assert.equal(counts.groq, callsBefore, "no provider was called");
    const other = await service.generate(hello({ userId: "u2" }));
    assert.equal(other.text.length > 0, true, "another user is unaffected");
  });
});

test("a failure to record usage never breaks the user's request", async () => {
  const logs = [];
  const brokenStore = { insert: async () => { throw new Error("db down"); }, totals: async () => ({ requests: 0, totalTokens: 0, costUsd: 0, unknownCostRequests: 0 }) };
  await inWorld({ usageStore: brokenStore, logger: { info() {}, warn() {}, debug() {}, error: (m) => logs.push(m) } }, async ({ service }) => {
    assert.equal((await service.generate(hello())).text, "groq says hi");
    assert.ok(logs.includes("ai_usage_record_failed"));
  });
});

/* ------------------------------ bad input ----------------------------- */

test("ambiguous input receives a clarification instead of an invalid-request error", async () => {
  await inWorld({}, async ({ service, counts }) => {
    const empty = await service.generate({ messages: [] });
    const temperature = await service.generate({ messages: [{ role: "user", content: "x" }], temperature: 9 });
    const audio = await service.generate({ messages: [{ role: "user", content: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }] }] });
    assert.match(empty.text, /more detail/i);
    assert.match(temperature.text, /rephrase/i);
    assert.match(audio.text, /supported input/i);
    assert.equal(empty.routing.clarification, true);
    assert.equal(temperature.routing.clarification, true);
    assert.equal(audio.routing.clarification, true);
    assert.deepEqual(counts, { groq: 0, openrouter: 0, gemini: 0 });
  });
});

test("streaming ambiguous input yields a clarification without calling a provider", async () => {
  await inWorld({}, async ({ service, counts }) => {
    const events = await collect(service.stream({ messages: [] }));
    assert.equal(events[0].type, "text");
    assert.match(events[0].delta, /more detail/i);
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).response.routing.clarification, true);
    assert.deepEqual(counts, { groq: 0, openrouter: 0, gemini: 0 });
  });
});

test("when every provider rejects a request, the result asks for clarification instead of claiming invalid", async () => {
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = fail(400, "unsupported parameter");
    b.openrouter.chat = fail(400, "unsupported parameter");
    const result = await service.generate(hello());
    assert.match(result.text, /more detail/i);
    assert.equal(result.routing.clarification, true);
  });
});

test("cancelling with an abort signal ends the request as cancelled and records it", async () => {
  await inWorld({}, async ({ service, b, store }) => {
    b.groq.chat = async () => { await sleep(3000); };
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 80);
    const err = await rejection(service.generate(hello({ signal: ctl.signal })));
    assert.deepEqual({ s: err.statusCode, c: err.code }, { s: 499, c: "REQUEST_CANCELLED" });
    assert.equal((await lastUsage(store)).status, "cancelled");
  });
});

/* ------------------------------- streaming ---------------------------- */

test("streaming: text arrives live, then a complete verified result with usage; the request is accounted for", async () => {
  await inWorld({}, async ({ service, b, store }) => {
    b.groq.chat = sse([chunk("Hel"), chunk("lo"), finish({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }), "[DONE]"]);
    const events = await collect(service.stream(hello()));
    assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.delta), ["Hel", "lo"]);
    const done = events.at(-1);
    assert.equal(done.type, "done");
    assert.equal(done.response.text, "Hello");
    assert.deepEqual({ t: done.response.usage.totalTokens, s: done.response.usage.source, m: done.response.model.ref }, { t: 6, s: "provider", m: "groq:g1" });
    const rec = await lastUsage(store);
    assert.deepEqual({ st: rec.status, stream: rec.stream, tok: rec.totalTokens }, { st: "success", stream: true, tok: 6 });
  });
});

test("streaming: a failure before any text fails over invisibly", async () => {
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = fail(500);
    b.openrouter.chat = sse([chunk("from openrouter"), finish(), "[DONE]"]);
    const events = await collect(service.stream(hello()));
    assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.delta), ["from openrouter"]);
    assert.equal(events.at(-1).response.routing.fallbackUsed, true);
  });
});

test("streaming: an error after text was delivered ends the stream honestly - no splicing in another provider", async () => {
  await inWorld({}, async ({ service, b, counts, store }) => {
    b.groq.chat = sse([chunk("part"), { error: { code: 500, message: "died mid-stream" } }]);
    const seen = [];
    const err = await rejection((async () => { for await (const e of service.stream(hello())) seen.push(e); })());
    assert.deepEqual(seen.filter((e) => e.type === "text").map((e) => e.delta), ["part"]);
    assert.deepEqual({ s: err.statusCode, c: err.code, partial: err.details.partial }, { s: 502, c: "AI_STREAM_INTERRUPTED", partial: true });
    assert.equal(counts.openrouter, 0);
    const rec = await lastUsage(store);
    assert.deepEqual({ st: rec.status, stream: rec.stream }, { st: "failed", stream: true });
  });
});

test("streaming: a consumer that walks away is recorded as cancelled and the upstream request is closed", async () => {
  await inWorld({}, async ({ service, b, store, server }) => {
    b.groq.chat = (_r, _q, res) => { startSse(res); const t = setInterval(() => writeSse(res, chunk("x")), 15); res.on("close", () => clearInterval(t)); };
    for await (const e of service.stream(hello())) { if (e.type === "text") break; }
    await sleep(150);
    assert.equal((await lastUsage(store)).status, "cancelled");
    assert.equal(server.requests.find((r) => r.path.endsWith("/chat/completions")).closed, true);
  });
});

test("streaming: invalid JSON found after streaming is flagged on the result, not thrown", async () => {
  await inWorld({}, async ({ service, b }) => {
    b.groq.chat = sse([chunk("not json at all"), finish(), "[DONE]"]);
    const done = (await collect(service.stream(hello({ responseFormat: { type: "json_object" } })))).at(-1);
    assert.equal(done.response.verification.valid, false);
    assert.match(done.response.verification.issues[0], /not valid JSON/);
  });
});

test("streaming: limit and capability errors are raised before any stream starts", async () => {
  await inWorld({ env: { AI_USER_DAILY_TOKEN_LIMIT: "10" } }, async ({ service, runtime, counts }) => {
    await runtime.usage.record({ userId: "u1", providerId: "groq", model: "g1", status: "success", totalTokens: 50, usageSource: "provider", estimatedCostUsd: null });
    const err = await rejection(collect(service.stream(hello())));
    assert.equal(err.code, "USAGE_LIMIT_EXCEEDED");
    assert.equal(counts.groq, 0);
  });
});
