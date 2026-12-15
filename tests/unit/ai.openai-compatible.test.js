import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Capability, Confidence, ModelKind } from "../../src/ai/capabilities.js";
import { ErrorKind, ProviderError } from "../../src/ai/errors.js";
import { CloudflareProvider, normalizeCloudflareBaseUrl } from "../../src/ai/providers/CloudflareProvider.js";
import { GenericOpenAIProvider } from "../../src/ai/providers/GenericOpenAIProvider.js";
import { GroqProvider } from "../../src/ai/providers/GroqProvider.js";
import { OpenRouterProvider } from "../../src/ai/providers/OpenRouterProvider.js";
import { collect, rejection, sendJson, sleep, startFakeServer, startSse, writeSse } from "../helpers/fakeProviderServer.js";

const KEY = "gsk_unit_test_key_1234567890";
const hello = { model: "test-model", messages: [{ role: "user", content: "hi" }] };
const completion = (over = {}) => ({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, ...over });

async function withServer(handler, fn) {
  const server = await startFakeServer(handler);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}
const groqFor = (server, extra = {}) => new GroqProvider({ apiKey: KEY, baseUrl: `${server.url}/openai/v1`, ...extra });

/* ----------------------------- generate: success --------------------- */

test("groq generate: request shape, auth, parameter names and normalised response", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, completion()), async (server) => {
    const out = await groqFor(server).generate({ ...hello, maxOutputTokens: 100, temperature: 0.5, topP: 0.9, seed: 7, stop: ["END"] });
    assert.equal(out.text, "Hello");
    assert.equal(out.finishReason, "stop");
    assert.equal(out.providerId, "groq");
    assert.equal(out.model, "test-model");
    assert.equal(typeof out.latencyMs, "number");
    assert.deepEqual({ ...out.usage }, { inputTokens: 10, outputTokens: 5, totalTokens: 15, reasoningTokens: null, cachedInputTokens: null, source: "provider" });

    const req = server.requests[0];
    assert.equal(req.path, "/openai/v1/chat/completions");
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    assert.equal(req.body.max_completion_tokens, 100, "Groq uses max_completion_tokens");
    assert.equal("max_tokens" in req.body, false);
    assert.equal("n" in req.body, false, "Groq only supports n=1, so it is never sent");
    assert.equal(req.body.top_p, 0.9);
    assert.deepEqual(req.body.stop, ["END"]);
    assert.equal("stream" in req.body, false);
  });
});

test("missing usage is reported as unavailable, never as zero", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, completion({ usage: undefined })), async (server) => {
    const out = await groqFor(server).generate(hello);
    assert.equal(out.usage.source, "unavailable");
    assert.equal(out.usage.totalTokens, null);
  });
});

test("tool calls are parsed; invalid argument JSON is flagged, not hidden", async () => {
  await withServer(
    (_r, _q, res) =>
      sendJson(res, 200, {
        id: "x",
        choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }, { id: "c2", type: "function", function: { name: "get_time", arguments: "{oops" } }] } }]
      }),
    async (server) => {
      const out = await groqFor(server).generate({ ...hello, tools: [{ name: "get_weather", parameters: { type: "object", properties: {} } }, { name: "get_time" }] });
      assert.equal(out.finishReason, "tool_calls");
      assert.deepEqual(out.toolCalls[0].arguments, { city: "Paris" });
      assert.equal(out.toolCalls[1].argumentsError, "Tool arguments were not valid JSON.");
      assert.equal(out.text, "");
    }
  );
});

test("request mapping: tools, toolChoice, tool history, images, JSON modes", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, completion()), async (server) => {
    const p = groqFor(server);
    await p.generate({
      model: "m",
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "AAAA" }, { type: "image_url", url: "https://img.test/a.png" }] },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { q: "x" } }] },
        { role: "tool", toolCallId: "c1", content: "result" }
      ],
      tools: [{ name: "lookup", description: "d", parameters: { type: "object", properties: { q: { type: "string" } } } }],
      toolChoice: { name: "lookup" },
      responseFormat: { type: "json_object" }
    });
    const body = server.requests[0].body;
    assert.deepEqual(body.messages[0], { role: "system", content: "be brief" });
    assert.equal(body.messages[1].content[1].image_url.url, "data:image/png;base64,AAAA");
    assert.equal(body.messages[1].content[2].image_url.url, "https://img.test/a.png");
    assert.deepEqual(body.messages[2].tool_calls[0], { id: "c1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } });
    assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "c1", content: "result" });
    assert.equal(body.tools[0].type, "function");
    assert.deepEqual(body.tool_choice, { type: "function", function: { name: "lookup" } });
    assert.deepEqual(body.response_format, { type: "json_object" });

    await p.generate({ ...hello, responseFormat: { type: "json_schema", name: "out", schema: { type: "object" } } });
    assert.deepEqual(server.requests[1].body.response_format, { type: "json_schema", json_schema: { name: "out", schema: { type: "object" } } });
  });
});

/* ------------------------------ generate: errors --------------------- */

const errorCase = async (status, body, headers) => {
  let error;
  await withServer((_r, _q, res) => sendJson(res, status, body, headers), async (server) => {
    error = await rejection(groqFor(server).generate(hello));
  });
  return error;
};

test("401 becomes a non-retryable auth error and never echoes the API key", async () => {
  const err = await errorCase(401, { error: { message: `Invalid API Key: ${KEY}`, type: "invalid_request_error" } });
  assert.ok(err instanceof ProviderError);
  assert.equal(err.kind, ErrorKind.AUTH);
  assert.equal(err.retryable, false);
  assert.equal(err.status, 401);
  assert.equal(err.providerId, "groq");
  assert.ok(!err.message.includes(KEY) && !JSON.stringify(err).includes(KEY), err.message);
});

test("429 is retryable and carries Retry-After; quota wording makes it non-retryable", async () => {
  const rate = await errorCase(429, { error: { message: "Rate limit reached" } }, { "retry-after": "2" });
  assert.equal(rate.kind, ErrorKind.RATE_LIMIT);
  assert.equal(rate.retryable, true);
  assert.equal(rate.retryAfterMs, 2000);
  const quota = await errorCase(429, { error: { message: "You exceeded your current quota, please check your plan and billing" } });
  assert.equal(quota.kind, ErrorKind.QUOTA);
  assert.equal(quota.retryable, false);
});

test("other statuses map correctly (5xx, context length, unknown model, HTML error pages)", async () => {
  assert.equal((await errorCase(500, { error: { message: "boom" } })).kind, ErrorKind.SERVER_ERROR);
  assert.equal((await errorCase(503, { error: { message: "overloaded" } })).retryable, true);
  assert.equal((await errorCase(400, { error: { message: "Please reduce the length of the messages; maximum context length exceeded" } })).kind, ErrorKind.CONTEXT_LENGTH);
  assert.equal((await errorCase(404, { error: { message: "The model `nope` does not exist" } })).kind, ErrorKind.MODEL_NOT_FOUND);
  const html = await withServer((_r, _q, res) => { res.writeHead(502, { "content-type": "text/html" }); res.end("<html>Bad gateway</html>"); }, (s) => rejection(groqFor(s).generate(hello)));
  assert.equal(html.kind, ErrorKind.SERVER_ERROR);
  assert.equal(html.status, 502);
});

test("a 200 response that is not JSON, or has no choices, is invalid_response (retryable)", async () => {
  const notJson = await withServer((_r, _q, res) => { res.writeHead(200); res.end("<<<"); }, (s) => rejection(groqFor(s).generate(hello)));
  assert.equal(notJson.kind, ErrorKind.INVALID_RESPONSE);
  const empty = await withServer((_r, _q, res) => sendJson(res, 200, { choices: [] }), (s) => rejection(groqFor(s).generate(hello)));
  assert.equal(empty.kind, ErrorKind.INVALID_RESPONSE);
  assert.equal(empty.retryable, true);
});

test("timeout, caller cancellation and connection failure are distinct kinds", async () => {
  await withServer(async () => { await sleep(2000); }, async (server) => {
    const timeout = await rejection(groqFor(server).generate(hello, { timeoutMs: 150 }));
    assert.equal(timeout.kind, ErrorKind.TIMEOUT);
    assert.equal(timeout.retryable, true);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const cancelled = await rejection(groqFor(server).generate(hello, { signal: controller.signal }));
    assert.equal(cancelled.kind, ErrorKind.CANCELLED);
    assert.equal(cancelled.retryable, false);

    const already = new AbortController();
    already.abort();
    assert.equal((await rejection(groqFor(server).generate(hello, { signal: already.signal }))).kind, ErrorKind.CANCELLED);
  });

  const dead = await startFakeServer(() => {});
  const url = dead.url;
  await dead.close();
  const down = await rejection(new GroqProvider({ apiKey: KEY, baseUrl: `${url}/openai/v1` }).generate(hello));
  assert.equal(down.kind, ErrorKind.NETWORK);
  assert.equal(down.retryable, true);
});

test("a redirecting API host is refused and credentials are not forwarded", async () => {
  const target = await startFakeServer((_r, _q, res) => sendJson(res, 200, completion()));
  try {
    await withServer((_r, _q, res) => { res.writeHead(302, { location: `${target.url}/steal` }); res.end(); }, async (server) => {
      const err = await rejection(groqFor(server).generate(hello));
      assert.ok(err instanceof ProviderError);
      assert.equal(target.requests.length, 0, "the redirect target must never be contacted");
    });
  } finally {
    await target.close();
  }
});

test("an unconfigured provider refuses calls without any network traffic", async () => {
  const p = new GroqProvider({});
  assert.equal(p.configured, false);
  const err = await rejection(p.generate(hello));
  assert.equal(err.kind, ErrorKind.UNAVAILABLE);
  assert.match(err.message, /GROQ_API_KEY/);
  assert.equal((await p.ping()).ok, false);
  assert.ok(!JSON.stringify(p.describe()).includes("apiKey"));
});

test("invalid requests fail before any network call", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, completion()), async (server) => {
    const err = await rejection(groqFor(server).generate({ model: "m", messages: [] }));
    assert.equal(err.kind, ErrorKind.INVALID_REQUEST);
    assert.equal(err.providerId, "groq");
    assert.equal(server.requests.length, 0);
  });
});

/* ------------------------------ streaming ---------------------------- */

const streamFrom = (writer) => (_r, _q, res) => { startSse(res); writer(res); res.end(); };
const textChunk = (content) => ({ id: "s1", choices: [{ delta: { content } }] });

test("streaming: deltas arrive in order, usage is read, one done event ends the stream", async () => {
  await withServer(
    streamFrom((res) => {
      writeSse(res, { id: "s1", choices: [{ delta: { role: "assistant", content: "" } }] });
      writeSse(res, textChunk("Hel"));
      writeSse(res, textChunk("lo"));
      writeSse(res, { id: "s1", choices: [{ delta: {}, finish_reason: "stop" }], x_groq: { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } });
      writeSse(res, "[DONE]");
    }),
    async (server) => {
      const events = await collect(groqFor(server).stream(hello));
      assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.delta), ["Hel", "lo"]);
      const done = events.at(-1);
      assert.equal(done.type, "done");
      assert.equal(events.filter((e) => e.type === "done").length, 1);
      assert.equal(done.response.text, "Hello");
      assert.equal(done.response.finishReason, "stop");
      assert.equal(done.response.usage.totalTokens, 5);
      assert.equal(done.response.providerId, "groq");
      assert.equal(server.requests[0].body.stream, true);
    }
  );
});

test("streaming: OpenRouter style - comment lines ignored, usage in a trailing empty-choices chunk", async () => {
  const server = await startFakeServer(
    streamFrom((res) => {
      res.write(": OPENROUTER PROCESSING\n\n");
      writeSse(res, textChunk("Hi"));
      res.write(": OPENROUTER PROCESSING\n\n");
      writeSse(res, { id: "s1", choices: [{ delta: {}, finish_reason: "stop" }] });
      writeSse(res, { id: "s1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } });
      writeSse(res, "[DONE]");
    })
  );
  try {
    const p = new OpenRouterProvider({ apiKey: "sk-or-v1-testkey123456", baseUrl: `${server.url}/api/v1`, appUrl: "https://app.test", appName: "Universal AI" });
    const events = await collect(p.stream(hello));
    const done = events.at(-1).response;
    assert.equal(done.text, "Hi");
    assert.equal(done.usage.totalTokens, 8);
    const req = server.requests[0];
    assert.equal(req.path, "/api/v1/chat/completions");
    assert.equal(req.headers["http-referer"], "https://app.test");
    assert.equal(req.headers["x-openrouter-title"], "Universal AI");
  } finally {
    await server.close();
  }
});

test("streaming: tool-call fragments are assembled into complete calls", async () => {
  await withServer(
    streamFrom((res) => {
      writeSse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_weather", arguments: "" } }] } }] });
      writeSse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] } }] });
      writeSse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Paris"}' } }, { index: 1, id: "c2", function: { name: "t", arguments: "{}" } }] } }] });
      writeSse(res, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      writeSse(res, "[DONE]");
    }),
    async (server) => {
      const events = await collect(groqFor(server).stream({ ...hello, tools: [{ name: "get_weather" }, { name: "t" }] }));
      const calls = events.filter((e) => e.type === "tool_call").map((e) => e.toolCall);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].arguments, { city: "Paris" });
      assert.equal(calls[0].name, "get_weather");
      assert.equal(events.at(-1).response.finishReason, "tool_calls");
      assert.equal(events.at(-1).response.toolCalls.length, 2);
    }
  );
});

test("streaming: an error mid-stream surfaces after the partial text that was already delivered", async () => {
  await withServer(
    streamFrom((res) => {
      writeSse(res, textChunk("par"));
      writeSse(res, { error: { code: 429, message: "Rate limit exceeded mid-stream" } });
    }),
    async (server) => {
      const seen = [];
      const err = await rejection((async () => { for await (const e of groqFor(server).stream(hello)) seen.push(e); })());
      assert.deepEqual(seen.map((e) => e.delta), ["par"]);
      assert.equal(err.kind, ErrorKind.RATE_LIMIT);
    }
  );
});

test("streaming: a stream that ends without finishing is an error, not a silent truncation", async () => {
  await withServer(streamFrom((res) => writeSse(res, textChunk("cut off"))), async (server) => {
    const err = await rejection(collect(groqFor(server).stream(hello)));
    assert.equal(err.kind, ErrorKind.INVALID_RESPONSE);
  });
});

test("streaming: a finish_reason without [DONE] is accepted; malformed events are rejected", async () => {
  await withServer(streamFrom((res) => { writeSse(res, textChunk("ok")); writeSse(res, { choices: [{ delta: {}, finish_reason: "length" }] }); }), async (server) => {
    const done = (await collect(groqFor(server).stream(hello))).at(-1).response;
    assert.equal(done.finishReason, "length");
  });
  await withServer(streamFrom((res) => writeSse(res, "{not json")), async (server) => {
    assert.equal((await rejection(collect(groqFor(server).stream(hello)))).kind, ErrorKind.INVALID_RESPONSE);
  });
});

test("streaming: HTTP errors before the stream starts are normalised like non-streaming errors", async () => {
  await withServer((_r, _q, res) => sendJson(res, 401, { error: { message: "bad key" } }), async (server) => {
    assert.equal((await rejection(collect(groqFor(server).stream(hello)))).kind, ErrorKind.AUTH);
  });
});

test("streaming: an idle stream times out", async () => {
  await withServer((_r, _q, res) => { startSse(res); writeSse(res, textChunk("one")); /* then stall */ }, async (server) => {
    const seen = [];
    const err = await rejection((async () => { for await (const e of groqFor(server).stream(hello, { idleTimeoutMs: 150 })) seen.push(e); })());
    assert.equal(err.kind, ErrorKind.TIMEOUT);
    assert.equal(seen.length, 1);
  });
});

test("streaming: cancelling mid-stream stops the request", async () => {
  await withServer((_r, _q, res) => { startSse(res); const t = setInterval(() => writeSse(res, textChunk("x")), 20); res.on("close", () => clearInterval(t)); }, async (server) => {
    const controller = new AbortController();
    const err = await rejection((async () => { let n = 0; for await (const e of groqFor(server).stream(hello, { signal: controller.signal })) { if (e.type === "text" && ++n === 3) controller.abort(); } })());
    assert.equal(err.kind, ErrorKind.CANCELLED);
    await sleep(100);
    assert.equal(server.requests[0].closed, true, "the server-side connection must be closed");
  });
});

test("streaming: a consumer that stops early releases the connection", async () => {
  await withServer((_r, _q, res) => { startSse(res); const t = setInterval(() => writeSse(res, textChunk("x")), 20); res.on("close", () => clearInterval(t)); }, async (server) => {
    for await (const e of groqFor(server).stream(hello)) { if (e.type === "text") break; }
    await sleep(150);
    assert.equal(server.requests[0].closed, true);
  });
});

/* --------------------------- body-level errors ----------------------- */

test("OpenRouter: an error inside a 200 response is classified by its embedded code", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, { error: { code: 429, message: "Rate limit exceeded", metadata: { provider_name: "x" } } }), async (server) => {
    const p = new OpenRouterProvider({ apiKey: "sk-or-v1-testkey123456", baseUrl: `${server.url}/api/v1` });
    const err = await rejection(p.generate(hello));
    assert.equal(err.kind, ErrorKind.RATE_LIMIT);
  });
  await withServer((_r, _q, res) => sendJson(res, 200, { choices: [{ finish_reason: "error", message: { content: "" } }] }), async (server) => {
    const p = new OpenRouterProvider({ apiKey: "sk-or-v1-testkey123456", baseUrl: `${server.url}/api/v1` });
    assert.equal((await rejection(p.generate(hello))).kind, ErrorKind.SERVER_ERROR);
  });
});

/* --------------------------- Cloudflare specifics -------------------- */

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const cfFor = (server, extra = {}) => new CloudflareProvider({ accountId: ACCOUNT, apiToken: "cf_token_abcdefghijklmnop", baseUrl: `${server.url}/client/v4`, ...extra });

test("cloudflare: account-scoped URL, bearer token, optional gateway header, native error format", async () => {
  await withServer((req, _q, res) => (req.body.model === "bad" ? sendJson(res, 401, { success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }) : sendJson(res, 200, completion())), async (server) => {
    const out = await cfFor(server, { gatewayId: "default" }).generate({ ...hello, model: "@cf/meta/some-model" });
    assert.equal(out.text, "Hello");
    const req = server.requests[0];
    assert.equal(req.path, `/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`);
    assert.equal(req.headers.authorization, "Bearer cf_token_abcdefghijklmnop");
    assert.equal(req.headers["cf-aig-gateway-id"], "default");

    await cfFor(server).generate({ ...hello, model: "@cf/x" });
    assert.equal(server.requests[1].headers["cf-aig-gateway-id"], undefined, "the gateway header is opt-in");

    const err = await rejection(cfFor(server).generate({ ...hello, model: "bad" }));
    assert.equal(err.kind, ErrorKind.AUTH);
    assert.equal(err.code, "10000");
    assert.ok(!err.message.includes("cf_token"));
  });
});

test("cloudflare: merges multiple system messages into the single instruction accepted by the API", () => {
  const p = cfFor({ url: "http://127.0.0.1:9" });
  const body = p.buildBody({
    model: "@cf/meta/some-model",
    messages: [
      { role: "system", content: "Application identity" },
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" },
      { role: "system", content: "Conversation policy" },
      { role: "system", content: "Response language" },
      { role: "user", content: "Current question" }
    ]
  }, { stream: false });
  assert.deepEqual(body.messages.filter((message) => message.role === "system"), [{
    role: "system",
    content: "Application identity\n\nConversation policy\n\nResponse language"
  }]);
  assert.deepEqual(body.messages.filter((message) => message.role !== "system").map((message) => message.content), [
    "Earlier question",
    "Earlier answer",
    "Current question"
  ]);
});

test("cloudflare: requires both account id and token; image input is refused", async () => {
  assert.equal(new CloudflareProvider({ accountId: ACCOUNT }).configured, false);
  assert.match(new CloudflareProvider({ accountId: ACCOUNT }).unconfiguredReason, /TOKEN/);
  assert.match(new CloudflareProvider({ apiToken: "t" }).unconfiguredReason, /ACCOUNT_ID/);
  const p = new CloudflareProvider({ accountId: ACCOUNT, apiToken: "cf_token_abcdefghijklmnop", baseUrl: "http://127.0.0.1:9" });
  const err = await rejection(p.generate({ model: "m", messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }] }));
  assert.equal(err.kind, ErrorKind.UNSUPPORTED);
});

test("cloudflare: accepts the existing account-scoped OpenAI-compatible base URL", () => {
  assert.equal(
    normalizeCloudflareBaseUrl(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1`),
    "https://api.cloudflare.com/client/v4"
  );
});

test("Cloudflare provider-owned free eligibility delegates to the official catalog", () => {
  const p = new CloudflareProvider({
    accountId: ACCOUNT,
    apiToken: "cf_token_abcdefghijklmnop",
    freeCatalog: {
      isFree: (providerId, modelId) => providerId === "cloudflare" && modelId === "@cf/openai/gpt-oss-120b"
    }
  });
  assert.equal(p.freeEligibility({ id: "@cf/openai/gpt-oss-120b" }).eligible, true);
  assert.equal(p.freeEligibility({ id: "@cf/thinkingmachines/inkling-2-small" }).eligible, false);
});

/* ------------------------------ model discovery ---------------------- */

test("groq model list: kinds, long context and inactive models", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, { object: "list", data: [
    { id: "chat-a", active: true, context_window: 131072 },
    { id: "chat-b", active: true, context_window: 8192 },
    { id: "whisper-large-x", active: true, context_window: 448 },
    { id: "some-guard-model", active: true, context_window: 4096 },
    { id: "retired", active: false, context_window: 8192 },
    { nope: true }
  ] }), async (server) => {
    const models = await groqFor(server).listModels();
    const by = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.equal(models.length, 5, "entries without an id are skipped");
    assert.equal(by["chat-a"].kind, ModelKind.CHAT);
    assert.equal(by["chat-a"].capabilities[Capability.LONG_CONTEXT], Confidence.DECLARED);
    assert.equal(by["chat-b"].capabilities[Capability.LONG_CONTEXT], undefined);
    assert.equal(by["chat-a"].capabilities[Capability.TEXT_GENERATION], Confidence.ASSUMED, "inferred, so only 'assumed'");
    assert.equal(by["chat-a"].capabilities[Capability.TOOL_CALLING], undefined, "Groq's list does not say, so it is not claimed");
    assert.equal(by["whisper-large-x"].kind, ModelKind.TRANSCRIPTION);
    assert.equal(by["some-guard-model"].kind, ModelKind.MODERATION);
    assert.equal(by.retired.available, false);
    assert.equal(server.requests[0].method, "GET");
    assert.equal(server.requests[0].path, "/openai/v1/models");
  });

  test("Groq provider-owned free eligibility is quota-based", () => {
    const p = new GroqProvider({ apiKey: "test" });
    assert.deepEqual(p.freeEligibility({ id: "llama" }), {
      eligible: true,
      reason: "groq_free_quota"
    });
  });
});

test("groq model list: known vision families are inferred as image-capable, text-only models are not", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, { object: "list", data: [
    { id: "meta-llama/llama-4-scout-17b-16e-instruct", active: true, context_window: 1048576 },
    { id: "meta-llama/llama-4-maverick-17b-128e-instruct", active: true, context_window: 1048576 },
    { id: "meta-llama/llama-3.2-90b-vision-preview", active: true, context_window: 131072 },
    { id: "qwen-qwq-32b", active: true, context_window: 131072 },
    { id: "llama-3.3-70b-versatile", active: true, context_window: 131072 }
  ] }), async (server) => {
    const models = await groqFor(server).listModels();
    const by = Object.fromEntries(models.map((m) => [m.id, m]));
    for (const id of ["meta-llama/llama-4-scout-17b-16e-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct", "meta-llama/llama-3.2-90b-vision-preview"]) {
      assert.equal(by[id].capabilities[Capability.IMAGE_UNDERSTANDING], Confidence.ASSUMED, `${id} should be inferred image-capable`);
      assert.equal(by[id].capabilities[Capability.MULTIMODAL], Confidence.ASSUMED, `${id} should be inferred multimodal`);
    }
    for (const id of ["qwen-qwq-32b", "llama-3.3-70b-versatile"]) {
      assert.equal(by[id].capabilities[Capability.IMAGE_UNDERSTANDING], undefined, `${id} must not claim image understanding`);
    }
  });
});

test("openrouter model list: capabilities are declared from modalities and supported parameters", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, { data: [
    { id: "vendor/vision-model:free", name: "Vision", context_length: 200000, architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] }, supported_parameters: ["tools", "structured_outputs", "response_format", "reasoning", "temperature"], top_provider: { max_completion_tokens: 8192 }, pricing: { prompt: "0.000003", completion: "0.000015" } },
    { id: "vendor/plain", name: "Plain", context_length: 8192, architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["temperature"], pricing: { prompt: "-1", completion: "-1" } },
    { id: "vendor/unknown:free", pricing: { prompt: null, completion: "" } },
    { id: "vendor/image-gen", architecture: { input_modalities: ["text"], output_modalities: ["image"] } }
  ] }), async (server) => {
    const p = new OpenRouterProvider({ apiKey: "sk-or-v1-testkey123456", baseUrl: `${server.url}/api/v1` });
    const by = Object.fromEntries((await p.listModels()).map((m) => [m.id, m]));
    const v = by["vendor/vision-model:free"];
    for (const cap of [Capability.TEXT_GENERATION, Capability.STREAMING, Capability.TOOL_CALLING, Capability.STRUCTURED_OUTPUT, Capability.JSON_MODE, Capability.REASONING, Capability.IMAGE_UNDERSTANDING, Capability.DOCUMENT_ANALYSIS, Capability.MULTIMODAL, Capability.LONG_CONTEXT]) {
      assert.equal(v.capabilities[cap], Confidence.DECLARED, cap);
    }
    assert.equal(v.maxOutputTokens, 8192);
    assert.deepEqual(v.pricing, { currency: "USD", inputPerMillionTokens: 3, outputPerMillionTokens: 15, source: "provider" });
    const plain = by["vendor/plain"];
    assert.equal(plain.capabilities[Capability.TOOL_CALLING], undefined);
    assert.equal(plain.pricing, undefined, "negative 'varies' prices are not invented into numbers");
    assert.equal(by["vendor/unknown:free"].pricing, undefined, "missing prices are not interpreted as zero");
    assert.equal(p.freeEligibility({ id: "vendor/unknown:free", pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 } }).eligible, true);
    assert.equal(p.freeEligibility({ id: "vendor/unknown", pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 } }).eligible, false);
    assert.equal(p.freeEligibility({ id: "vendor/unknown:free" }).eligible, false);
    assert.equal(by["vendor/image-gen"].kind, ModelKind.OTHER);
  });
});

test("cloudflare model list: pagination, tolerant parsing, deprecations", async () => {
  const page1 = Array.from({ length: 50 }, (_, i) => ({ name: `@cf/vendor/m${i}`, task: { name: "Text Generation" }, properties: i === 0 ? [{ property_id: "context_window", value: "128000" }, { property_id: "function_calling", value: "true" }] : [] }));
  const page2 = [
    { name: "@cf/vendor/embed", task: { name: "Text Embeddings" } },
    { name: "@cf/vendor/old", task: { name: "Text Generation" }, planned_deprecation_date: "2020-01-01" },
    { name: "@cf/vendor/asr", task: { name: "Automatic Speech Recognition" } },
    { weird: "shape" }
  ];
  await withServer((req, _q, res) => sendJson(res, 200, { success: true, errors: [], result: new URL(req.url, "http://x").searchParams.get("page") === "1" ? page1 : page2 }), async (server) => {
    const models = await cfFor(server).listModels();
    assert.equal(server.requests.length, 2, "a full first page triggers a second request, a short page stops");
    assert.equal(models.length, 53);
    const by = Object.fromEntries(models.map((m) => [m.id, m]));
    assert.equal(by["@cf/vendor/m0"].contextWindow, 128000);
    assert.equal(by["@cf/vendor/m0"].capabilities[Capability.TOOL_CALLING], Confidence.DECLARED);
    assert.equal(by["@cf/vendor/m1"].capabilities[Capability.TOOL_CALLING], undefined, "not stated, so not claimed");
    assert.equal(by["@cf/vendor/embed"].kind, ModelKind.EMBEDDING);
    assert.equal(by["@cf/vendor/asr"].kind, ModelKind.TRANSCRIPTION);
    assert.equal(by["@cf/vendor/old"].available, false);
  });
});

test("ping reports success and failure without throwing", async () => {
  await withServer((_r, _q, res) => sendJson(res, 200, { data: [] }), async (server) => {
    const ok = await groqFor(server).ping();
    assert.equal(ok.ok, true);
  });
  await withServer((_r, _q, res) => sendJson(res, 401, { error: { message: "no" } }), async (server) => {
    const bad = await groqFor(server).ping();
    assert.deepEqual({ ok: bad.ok, errorKind: bad.errorKind }, { ok: false, errorKind: ErrorKind.AUTH });
  });
});

/* ------------------------------ generic provider --------------------- */

test("generic OpenAI-compatible provider works without a key (e.g. a local server)", async () => {
  await withServer((req, _q, res) => (req.path.endsWith("/models") ? sendJson(res, 200, { data: [{ id: "llama-local" }] }) : sendJson(res, 200, completion())), async (server) => {
    const p = new GenericOpenAIProvider({ id: "ollama", displayName: "Ollama", baseUrl: `${server.url}/v1` });
    assert.equal(p.configured, true);
    assert.equal((await p.generate({ ...hello, maxOutputTokens: 9 })).text, "Hello");
    assert.equal(server.requests[0].headers.authorization, undefined);
    assert.equal(server.requests[0].body.max_tokens, 9);
    assert.equal((await p.listModels())[0].id, "llama-local");
  });
});
