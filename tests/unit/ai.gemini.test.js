import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Capability, Confidence, ModelKind } from "../../src/ai/capabilities.js";
import { ErrorKind } from "../../src/ai/errors.js";
import { GeminiProvider, normalizeGeminiBaseUrl, toGeminiSchema } from "../../src/ai/providers/GeminiProvider.js";
import { collect, rejection, sendJson, startFakeServer, startSse, writeSse } from "../helpers/fakeProviderServer.js";

const KEY = "AIzaSyUnitTestKey1234567890abcdefghi";
const hello = { model: "gemini-test", messages: [{ role: "user", content: "hi" }] };
const reply = (parts, extra = {}) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }, responseId: "r1", ...extra });

async function withGemini(handler, fn) {
  const server = await startFakeServer(handler);
  try {
    return await fn(new GeminiProvider({ apiKey: KEY, baseUrl: server.url }), server);
  } finally {
    await server.close();
  }
}

test("generate: URL, key in header (never in the URL), normalised response and usage", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "Hello" }])), async (p, server) => {
    const out = await p.generate({ ...hello, maxOutputTokens: 50, temperature: 0.2, topP: 0.8, seed: 3, stop: ["X"] });
    assert.equal(out.text, "Hello");
    assert.equal(out.finishReason, "stop");
    assert.equal(out.id, "r1");
    assert.equal(out.usage.inputTokens, 10);
    assert.equal(out.usage.outputTokens, 4);
    assert.equal(out.usage.totalTokens, 14);
    assert.equal(out.usage.source, "provider");
    const req = server.requests[0];
    assert.equal(req.path, "/v1beta/models/gemini-test:generateContent");
    assert.equal(req.headers["x-goog-api-key"], KEY);
    assert.ok(!req.url.includes(KEY), "the key must not appear in the URL");
    assert.deepEqual(req.body.generationConfig, { temperature: 0.2, topP: 0.8, maxOutputTokens: 50, seed: 3, stopSequences: ["X"] });
    assert.deepEqual(req.body.contents, [{ role: "user", parts: [{ text: "hi" }] }]);
  });
});

test("model ids are URL-encoded and a leading 'models/' is accepted", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }])), async (p, server) => {
    await p.generate({ ...hello, model: "models/gemini-x" });
    assert.equal(server.requests[0].path, "/v1beta/models/gemini-x:generateContent");
    await p.generate({ ...hello, model: "a/b?c" });
    assert.ok(server.requests[1].path.includes("a%2Fb%3Fc"), server.requests[1].path);
  });
});

test("system messages become systemInstruction; assistant maps to role 'model'; JSON mode sets responseMimeType", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "{}" }])), async (p, server) => {
    await p.generate({ model: "m", messages: [{ role: "system", content: "rule one" }, { role: "system", content: "rule two" }, { role: "user", content: "q" }, { role: "assistant", content: "a" }, { role: "user", content: "q2" }], responseFormat: { type: "json_object" } });
    const body = server.requests[0].body;
    assert.deepEqual(body.systemInstruction, { parts: [{ text: "rule one" }, { text: "rule two" }] });
    assert.deepEqual(body.contents.map((c) => c.role), ["user", "model", "user"]);
    assert.equal(body.generationConfig.responseMimeType, "application/json");
  });
});

test("inline images map to inlineData; remote image URLs are refused rather than fetched", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }])), async (p, server) => {
    await p.generate({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "what" }, { type: "image", mimeType: "image/png", data: "AAAA" }] }] });
    assert.deepEqual(server.requests[0].body.contents[0].parts[1], { inlineData: { mimeType: "image/png", data: "AAAA" } });
    const err = await rejection(p.generate({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", url: "https://img.test/a.png" }] }] }));
    assert.equal(err.kind, ErrorKind.UNSUPPORTED);
    assert.equal(server.requests.length, 1);
  });
});

test("schema-constrained output is reported as unsupported (not silently ignored)", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }])), async (p, server) => {
    const err = await rejection(p.generate({ ...hello, responseFormat: { type: "json_schema", schema: { type: "object" } } }));
    assert.equal(err.kind, ErrorKind.UNSUPPORTED);
    assert.equal(server.requests.length, 0);
  });
});

/* ------------------------------ tools ------------------------------- */

test("tool schemas are reduced to what Gemini accepts; empty schemas are omitted; toolChoice maps", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }])), async (p, server) => {
    await p.generate({
      ...hello,
      tools: [
        { name: "search", description: "d", parameters: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", additionalProperties: false, properties: { q: { type: ["string", "null"], description: "query", default: "x" }, tags: { type: "array", items: { type: "string", additionalProperties: false } } }, required: ["q"] } },
        { name: "ping" }
      ],
      toolChoice: { name: "search" }
    });
    const body = server.requests[0].body;
    const [search, ping] = body.tools[0].functionDeclarations;
    assert.deepEqual(search.parameters, { type: "object", properties: { q: { type: "string", nullable: true, description: "query" }, tags: { type: "array", items: { type: "string" } } }, required: ["q"] });
    assert.equal("parameters" in ping, false, "Gemini rejects empty object schemas");
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["search"] } });

    for (const [choice, mode] of [["auto", "AUTO"], ["none", "NONE"], ["required", "ANY"]]) {
      await p.generate({ ...hello, tools: [{ name: "ping" }], toolChoice: choice });
      assert.equal(server.requests.at(-1).body.toolConfig.functionCallingConfig.mode, mode);
    }
  });
  assert.throws(() => toGeminiSchema({ $ref: "#/defs/x" }), (e) => e.kind === ErrorKind.UNSUPPORTED);
});

test("function calls are parsed and thought signatures are preserved for the next turn", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([
    { functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: "SIG_A" },
    { functionCall: { name: "get_time", args: { tz: "UTC" } } }
  ])), async (p) => {
    const out = await p.generate({ ...hello, tools: [{ name: "get_weather" }, { name: "get_time" }] });
    assert.equal(out.finishReason, "tool_calls");
    assert.equal(out.toolCalls.length, 2);
    assert.deepEqual(out.toolCalls[0].arguments, { city: "Paris" });
    assert.deepEqual(out.toolCalls[0].providerMetadata, { thoughtSignature: "SIG_A" });
    assert.equal(out.toolCalls[1].providerMetadata, undefined, "only the first parallel call carries a signature");
    assert.notEqual(out.toolCalls[0].id, out.toolCalls[1].id);
  });
});

test("history round trip: signatures go back in their exact parts; parallel results share ONE content block", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "done" }])), async (p, server) => {
    await p.generate({
      model: "m",
      messages: [
        { role: "user", content: "weather and time?" },
        { role: "assistant", content: "", toolCalls: [
          { id: "c1", name: "get_weather", arguments: { city: "Paris" }, providerMetadata: { thoughtSignature: "SIG_A" } },
          { id: "c2", name: "get_time", arguments: { tz: "UTC" } }
        ] },
        { role: "tool", toolCallId: "c1", content: '{"temp":20}' },
        { role: "tool", toolCallId: "c2", content: "12:00" }
      ],
      tools: [{ name: "get_weather" }, { name: "get_time" }]
    });
    const contents = server.requests[0].body.contents;
    assert.equal(contents.length, 3, "user, model, and one combined tool-result block");
    assert.deepEqual(contents[1].parts, [
      { functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: "SIG_A" },
      { functionCall: { name: "get_time", args: { tz: "UTC" } } }
    ]);
    assert.equal(contents[2].role, "user");
    assert.deepEqual(contents[2].parts, [
      { functionResponse: { name: "get_weather", response: { temp: 20 } } },
      { functionResponse: { name: "get_time", response: { result: "12:00" } } }
    ]);
  });
});

test("a tool result whose function name cannot be determined is rejected before any request", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }])), async (p, server) => {
    const err = await rejection(p.generate({ model: "m", messages: [{ role: "user", content: "x" }, { role: "tool", toolCallId: "ghost", content: "r" }] }));
    assert.equal(err.kind, ErrorKind.INVALID_REQUEST);
    assert.equal(server.requests.length, 0);
  });
});

test("a text signature returned by the model is echoed on the assistant text part", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "answer", thoughtSignature: "SIG_T" }])), async (p, server) => {
    const out = await p.generate(hello);
    assert.deepEqual(out.providerMetadata, { thoughtSignature: "SIG_T" });
    await p.generate({ model: "m", messages: [{ role: "user", content: "q" }, { role: "assistant", content: out.text, providerMetadata: out.providerMetadata }, { role: "user", content: "again" }] });
    assert.deepEqual(server.requests[1].body.contents[1].parts, [{ text: "answer", thoughtSignature: "SIG_T" }]);
  });
});

/* --------------------------- finish reasons / blocks ------------------ */

const withFinish = (finishReason, parts = [{ text: "partial" }]) => ({ candidates: [{ content: { parts }, finishReason }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } });

test("finish reasons map to normalised values; abnormal ones become errors", async () => {
  const cases = { STOP: "stop", MAX_TOKENS: "length", SAFETY: "content_filter", RECITATION: "content_filter", PROHIBITED_CONTENT: "content_filter", OTHER: "other" };
  for (const [reason, expected] of Object.entries(cases)) {
    await withGemini((_r, _q, res) => sendJson(res, 200, withFinish(reason)), async (p) => {
      assert.equal((await p.generate(hello)).finishReason, expected, reason);
    });
  }
  await withGemini((_r, _q, res) => sendJson(res, 200, withFinish("MALFORMED_FUNCTION_CALL", [])), async (p) => {
    const err = await rejection(p.generate(hello));
    assert.equal(err.kind, ErrorKind.INVALID_RESPONSE);
    assert.equal(err.retryable, true);
  });
  await withGemini((_r, _q, res) => sendJson(res, 200, withFinish("MISSING_THOUGHT_SIGNATURE", [])), async (p) => {
    const err = await rejection(p.generate(hello));
    assert.equal(err.kind, ErrorKind.INVALID_REQUEST);
    assert.equal(err.retryable, false);
  });
});

test("a blocked prompt is content_filtered and not retryable or fallback-eligible", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, { promptFeedback: { blockReason: "SAFETY" } }), async (p) => {
    const err = await rejection(p.generate(hello));
    assert.equal(err.kind, ErrorKind.CONTENT_FILTERED);
    assert.equal(err.retryable, false);
    assert.equal(err.fallbackEligible, false);
  });
  await withGemini((_r, _q, res) => sendJson(res, 200, {}), async (p) => {
    assert.equal((await rejection(p.generate(hello))).kind, ErrorKind.INVALID_RESPONSE);
  });
});

test("thought summaries are not returned as answer text", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "thinking...", thought: true }, { text: "final" }])), async (p) => {
    assert.equal((await p.generate(hello)).text, "final");
  });
});

test("usage includes thoughts and tool-use prompt tokens as reported", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }], { usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 5, candidatesTokenCount: 4, thoughtsTokenCount: 20, totalTokenCount: 39, cachedContentTokenCount: 6 } })), async (p) => {
    const u = (await p.generate(hello)).usage;
    assert.deepEqual({ i: u.inputTokens, o: u.outputTokens, t: u.totalTokens, r: u.reasoningTokens, c: u.cachedInputTokens }, { i: 15, o: 4, t: 39, r: 20, c: 6 });
  });
});

test("usage metadata never reports missing prompt or output counts as zero", async () => {
  await withGemini((_r, _q, res) => sendJson(res, 200, reply([{ text: "x" }], {
    usageMetadata: { totalTokenCount: 14 }
  })), async (p) => {
    const usage = (await p.generate(hello)).usage;
    assert.equal(usage.inputTokens, null);
    assert.equal(usage.outputTokens, null);
    assert.equal(usage.totalTokens, 14);
    assert.equal(usage.source, "provider");
  });
});

/* -------------------------------- errors ------------------------------ */

test("error mapping: bad key reported as 400, regional restriction, quota, 5xx, and no key leakage", async () => {
  const run = async (status, message, apiStatus) => {
    let err;
    await withGemini((_r, _q, res) => sendJson(res, status, { error: { code: status, message: `${message} ${KEY}`, status: apiStatus } }), async (p) => { err = await rejection(p.generate(hello)); });
    assert.ok(!err.message.includes(KEY), err.message);
    return err;
  };
  assert.equal((await run(400, "API key not valid. Please pass a valid API key.", "INVALID_ARGUMENT")).kind, ErrorKind.AUTH);
  assert.equal((await run(400, "User location is not supported for the API use.", "FAILED_PRECONDITION")).kind, ErrorKind.UNAVAILABLE);
  assert.equal((await run(429, "You exceeded your current quota, please check your plan and billing details.", "RESOURCE_EXHAUSTED")).kind, ErrorKind.QUOTA);
  const rate = await run(429, "Resource has been exhausted (e.g. check quota).", "RESOURCE_EXHAUSTED");
  assert.ok([ErrorKind.QUOTA, ErrorKind.RATE_LIMIT].includes(rate.kind));
  assert.equal((await run(503, "The model is overloaded.", "UNAVAILABLE")).kind, ErrorKind.SERVER_ERROR);
  assert.equal((await run(404, "models/x is not found for API version v1beta", "NOT_FOUND")).kind, ErrorKind.MODEL_NOT_FOUND);
  assert.equal((await run(400, "Request contains an invalid argument.", "INVALID_ARGUMENT")).code, "INVALID_ARGUMENT");
});

/* ------------------------------- streaming ---------------------------- */

test("streaming: text deltas, a signature in an empty-text part, usage and a single done event", async () => {
  await withGemini((_r, _q, res) => { startSse(res); writeSse(res, { candidates: [{ content: { parts: [{ text: "Hel" }] } }], responseId: "s1" }); writeSse(res, { candidates: [{ content: { parts: [{ text: "lo" }] } }] }); writeSse(res, { candidates: [{ content: { parts: [{ text: "", thoughtSignature: "SIG_S" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }); res.end(); }, async (p, server) => {
    const events = await collect(p.stream(hello));
    assert.equal(server.requests[0].path, "/v1beta/models/gemini-test:streamGenerateContent");
    assert.ok(server.requests[0].url.includes("alt=sse"));
    assert.ok(!server.requests[0].url.includes(KEY));
    assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.delta), ["Hel", "lo"]);
    const done = events.at(-1).response;
    assert.equal(done.text, "Hello");
    assert.equal(done.usage.totalTokens, 5);
    assert.deepEqual(done.providerMetadata, { thoughtSignature: "SIG_S" });
    assert.equal(events.filter((e) => e.type === "done").length, 1);
  });
});

test("streaming: function calls arrive whole, with their signatures", async () => {
  await withGemini((_r, _q, res) => { startSse(res); writeSse(res, { candidates: [{ content: { parts: [{ functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: "SIG_F" }] }, finishReason: "STOP" }] }); res.end(); }, async (p) => {
    const events = await collect(p.stream({ ...hello, tools: [{ name: "get_weather" }] }));
    const call = events.find((e) => e.type === "tool_call").toolCall;
    assert.deepEqual(call.arguments, { city: "Paris" });
    assert.deepEqual(call.providerMetadata, { thoughtSignature: "SIG_F" });
    assert.equal(events.at(-1).response.finishReason, "tool_calls");
    assert.equal(events.at(-1).response.usage.source, "unavailable");
  });
});

test("streaming: truncated streams and blocked prompts are errors", async () => {
  await withGemini((_r, _q, res) => { startSse(res); writeSse(res, { candidates: [{ content: { parts: [{ text: "cut" }] } }] }); res.end(); }, async (p) => {
    assert.equal((await rejection(collect(p.stream(hello)))).kind, ErrorKind.INVALID_RESPONSE);
  });
  await withGemini((_r, _q, res) => { startSse(res); writeSse(res, { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }); res.end(); }, async (p) => {
    assert.equal((await rejection(collect(p.stream(hello)))).kind, ErrorKind.CONTENT_FILTERED);
  });
  await withGemini((_r, _q, res) => sendJson(res, 429, { error: { code: 429, message: "rate", status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "3" }), async (p) => {
    const err = await rejection(collect(p.stream(hello)));
    assert.equal(err.retryAfterMs, 3000);
  });
});

/* --------------------------- model discovery -------------------------- */

test("model list: pagination, kinds, token limits and honest capability confidence", async () => {
  await withGemini((req, _q, res) => {
    const token = new URL(req.url, "http://x").searchParams.get("pageToken");
    if (!token) return sendJson(res, 200, { models: [
      { name: "models/gemini-big", displayName: "Big", inputTokenLimit: 1000000, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"], thinking: true },
      { name: "models/gemini-small", inputTokenLimit: 32000, outputTokenLimit: 2048, supportedGenerationMethods: ["generateContent"] }
    ], nextPageToken: "T2" });
    return sendJson(res, 200, { models: [
      { name: "models/text-embed", supportedGenerationMethods: ["embedContent"], inputTokenLimit: 2048 },
      { name: "models/gemini-tts-x", supportedGenerationMethods: ["generateContent"] },
      { name: "models/live-only", supportedGenerationMethods: ["bidiGenerateContent"] }
    ] });
  }, async (p, server) => {
    const models = await p.listModels();
    assert.equal(server.requests.length, 2);
    assert.ok(server.requests[1].url.includes("pageToken=T2"));
    const by = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.equal(by["gemini-big"].contextWindow, 1000000);
    assert.equal(by["gemini-big"].maxOutputTokens, 65536);
    assert.equal(by["gemini-big"].capabilities[Capability.REASONING], Confidence.DECLARED);
    assert.equal(by["gemini-big"].capabilities[Capability.LONG_CONTEXT], Confidence.DECLARED);
    assert.equal(by["gemini-small"].capabilities[Capability.REASONING], undefined);
    assert.equal(by["gemini-big"].capabilities[Capability.TEXT_GENERATION], Confidence.DECLARED);
    for (const cap of [Capability.TOOL_CALLING, Capability.IMAGE_UNDERSTANDING, Capability.JSON_MODE]) {
      assert.equal(by["gemini-big"].capabilities[cap], Confidence.ASSUMED, `${cap} is only assumed for the family`);
    }
    assert.equal(by["gemini-big"].capabilities[Capability.STRUCTURED_OUTPUT], undefined, "not implemented by this adapter, so never claimed");
    assert.equal(by["text-embed"].kind, ModelKind.EMBEDDING);
    assert.equal(by["gemini-tts-x"].kind, ModelKind.SPEECH);
    assert.equal(by["live-only"].kind, ModelKind.OTHER);
    assert.equal(by["gemini-big"].id.startsWith("models/"), false);
  });
});

test("an unconfigured Gemini adapter refuses to call out", async () => {
  const p = new GeminiProvider({});
  assert.equal(p.configured, false);
  assert.equal((await rejection(p.generate(hello))).kind, ErrorKind.UNAVAILABLE);
});

test("Gemini accepts the existing OpenAI-compatible base URL override", () => {
  assert.equal(normalizeGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"), "https://generativelanguage.googleapis.com");
  assert.equal(normalizeGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta"), "https://generativelanguage.googleapis.com");
});

test("Gemini provider-owned free eligibility delegates to the official catalog", () => {
  const p = new GeminiProvider({
    apiKey: KEY,
    freeCatalog: { isFree: (providerId, modelId) => providerId === "gemini" && modelId === "gemini-4-hydrogen" }
  });
  assert.equal(p.freeEligibility({ id: "gemini-4-hydrogen" }).eligible, true);
  assert.equal(p.freeEligibility({ id: "gemini-4-carbon" }).eligible, false);
});
