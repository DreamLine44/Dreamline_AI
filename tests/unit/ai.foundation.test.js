import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ErrorKind, ProviderError, classifyHttpStatus } from "../../src/ai/errors.js";
import { redactSecrets } from "../../src/ai/redact.js";
import { parseSse } from "../../src/ai/http/sse.js";
import { parseRetryAfter, throwForStatus } from "../../src/ai/http/client.js";
import { createAbortScope } from "../../src/ai/http/abortScope.js";
import { normalizeGenerateRequest } from "../../src/ai/request.js";
import { parseToolArguments, providerUsage } from "../../src/ai/response.js";
import { readJson } from "../../src/ai/http/client.js";
import { collect, rejection, sleep } from "../helpers/fakeProviderServer.js";

const bodyOf = (chunks) =>
  new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? new TextEncoder().encode(c) : c);
      controller.close();
    }
  });

/* ------------------------------ errors ------------------------------ */

test("HTTP statuses classify into the right error kinds", () => {
  const cases = [
    [401, "", ErrorKind.AUTH],
    [403, "", ErrorKind.AUTH],
    [402, "", ErrorKind.QUOTA],
    [408, "", ErrorKind.TIMEOUT],
    [429, "slow down", ErrorKind.RATE_LIMIT],
    [429, "You exceeded your current quota, check billing", ErrorKind.QUOTA],
    [404, "The model `x` does not exist", ErrorKind.MODEL_NOT_FOUND],
    [404, "", ErrorKind.INVALID_REQUEST],
    [413, "", ErrorKind.CONTEXT_LENGTH],
    [400, "This model's maximum context length is 8192 tokens", ErrorKind.CONTEXT_LENGTH],
    [400, "bad field", ErrorKind.INVALID_REQUEST],
    [422, "", ErrorKind.INVALID_REQUEST],
    [500, "", ErrorKind.SERVER_ERROR],
    [503, "", ErrorKind.SERVER_ERROR],
    [400, "API key not valid. Please pass a valid API key.", ErrorKind.AUTH],
    [400, "User location is not supported for the API use.", ErrorKind.UNAVAILABLE]
  ];
  for (const [status, message, expected] of cases) assert.equal(classifyHttpStatus(status, message), expected, `${status} ${message}`);
});

test("retryable and fallback flags follow the error kind", () => {
  const e = (kind) => new ProviderError({ kind });
  assert.equal(e(ErrorKind.RATE_LIMIT).retryable, true);
  assert.equal(e(ErrorKind.TIMEOUT).retryable, true);
  assert.equal(e(ErrorKind.SERVER_ERROR).retryable, true);
  assert.equal(e(ErrorKind.AUTH).retryable, false);
  assert.equal(e(ErrorKind.INVALID_REQUEST).retryable, false);
  assert.equal(e(ErrorKind.INVALID_REQUEST).fallbackEligible, true, "another provider may accept provider-specific syntax");
  assert.equal(e(ErrorKind.CONTENT_FILTERED).fallbackEligible, false);
  assert.equal(e(ErrorKind.CANCELLED).fallbackEligible, false);
  assert.equal(e(ErrorKind.AUTH).fallbackEligible, true, "another provider has its own key");
  assert.equal(new ProviderError({ kind: "nonsense" }).kind, ErrorKind.UNKNOWN);
});

test("ProviderError.toJSON exposes no cause, stack or secrets", () => {
  const err = new ProviderError({ kind: ErrorKind.AUTH, providerId: "groq", status: 401, message: "nope", cause: new Error("secret-cause") });
  const json = JSON.stringify(err);
  assert.ok(!json.includes("secret-cause"));
  assert.ok(!json.includes("stack"));
  assert.equal(JSON.parse(json).kind, "auth");
});

test("Retry-After accepts seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter(undefined), undefined);
  assert.equal(parseRetryAfter("garbage"), undefined);
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now), 30000);
});

test("successful JSON responses are rejected when they exceed the response size limit", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(16 * 1024 * 1024));
      controller.enqueue(new Uint8Array([0]));
    },
    cancel() {
      cancelled = true;
    }
  });
  const response = new Response(body, { status: 200 });
  const err = await rejection(readJson(response, { providerId: "test" }));
  assert.equal(err.kind, ErrorKind.INVALID_RESPONSE);
  assert.match(err.message, /maximum size/);
  assert.equal(cancelled, true);
});

test("provider error responses are bounded and cancel oversized bodies", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024 + 1));
      controller.enqueue(new Uint8Array([0]));
    },
    cancel() {
      cancelled = true;
    }
  });

  await assert.rejects(() => throwForStatus(new Response(body, { status: 500 }), { providerId: "test" }), {
    kind: ErrorKind.SERVER_ERROR
  });
  assert.equal(cancelled, true);
});

/* ----------------------------- redaction ---------------------------- */

test("secrets are redacted from text, including keys in URLs and bearer tokens", () => {
  const out = redactSecrets("failed at https://x.test/v1?key=AIzaSyA1234567890abcdefghijklmnop&alt=sse with Bearer abcdefghijklmnop and gsk_abcdefghijklmnop12 and sk-or-v1-abcdefghijkl and mytoken-123456", ["mytoken-123456"]);
  assert.ok(!/AIza|abcdefghijklmnop|gsk_|sk-or-|mytoken/.test(out), out);
  assert.ok(out.includes("alt=sse"), "non-secret query params survive");
});

test("explicit secrets shorter than 8 characters are ignored (avoid mangling normal text)", () => {
  assert.equal(redactSecrets("abc is fine", ["abc"]), "abc is fine");
});

/* ------------------------------ abort scope ------------------------- */

test("abort scope reports why it aborted", async () => {
  const timeout = createAbortScope({ timeoutMs: 20 });
  await sleep(60);
  assert.equal(timeout.signal.aborted, true);
  assert.equal(timeout.reason, "timeout");

  const caller = new AbortController();
  const scope = createAbortScope({ timeoutMs: 5000, signal: caller.signal });
  caller.abort();
  assert.equal(scope.reason, "cancelled");
  scope.dispose();

  const pre = new AbortController();
  pre.abort();
  assert.equal(createAbortScope({ signal: pre.signal }).reason, "cancelled");
});

/* -------------------------------- SSE ------------------------------- */

test("SSE: events split across chunks, CRLF, comments, multi-line data", async () => {
  const events = await collect(
    parseSse(bodyOf([": keep-alive\n\nda", "ta: {\"a\":1}\r\n\r\nevent: ping\ndata: l1\ndata: l2\n", "\n", "data: last\n\n"]))
  );
  assert.deepEqual(events, [
    { event: undefined, data: '{"a":1}' },
    { event: "ping", data: "l1\nl2" },
    { event: undefined, data: "last" }
  ]);
});

test("SSE: a CRLF split exactly between two network chunks is not double-counted", async () => {
  const events = await collect(parseSse(bodyOf(["data: one\r", "\n\r", "\ndata: two\r\n\r\n"])));
  assert.deepEqual(events.map((e) => e.data), ["one", "two"]);
});

test("SSE: a CRLF inside one event, split across chunks, must not create a false event boundary", async () => {
  const events = await collect(parseSse(bodyOf(["data: l1\r", "\ndata: l2\r\n\r\n"])));
  assert.equal(events.length, 1, "one event with two data lines, not two events");
  assert.equal(events[0].data, "l1\nl2");
});

test("SSE: multi-byte characters split across chunks decode correctly", async () => {
  const bytes = new TextEncoder().encode("data: héllo 🌍\n\n");
  const events = await collect(parseSse(bodyOf([bytes.slice(0, 8), bytes.slice(8)])));
  assert.equal(events[0].data, "héllo 🌍");
});

test("SSE: a final event without the trailing blank line is still delivered", async () => {
  assert.deepEqual((await collect(parseSse(bodyOf(["data: tail"])))).map((e) => e.data), ["tail"]);
});

test("SSE: an unbounded event is rejected", async () => {
  const big = "data: " + "x".repeat(5 * 1024 * 1024);
  const err = await rejection(collect(parseSse(bodyOf([big]), { providerId: "t" })));
  assert.equal(err.kind, ErrorKind.INVALID_RESPONSE);
});

/* ----------------------------- request validation -------------------- */

const ok = { model: "m", messages: [{ role: "user", content: "hi" }] };

test("a minimal valid request normalises", () => {
  const r = normalizeGenerateRequest(ok);
  assert.equal(r.model, "m");
  assert.equal(r.messages[0].content, "hi");
  assert.ok(Object.isFrozen(r));
});

test("invalid requests are rejected with invalid_request", () => {
  const bad = [
    null,
    {},
    { model: "m" },
    { model: "m", messages: [] },
    { model: " ", messages: ok.messages },
    { model: "m", messages: [{ role: "system", content: "only system" }] },
    { model: "m", messages: [{ role: "wizard", content: "x" }] },
    { model: "m", messages: [{ role: "user", content: 5 }] },
    { ...ok, temperature: 3 },
    { ...ok, topP: -1 },
    { ...ok, maxOutputTokens: 0 },
    { ...ok, maxOutputTokens: 1.5 },
    { ...ok, stop: "x" },
    { ...ok, stop: ["a", "b", "c", "d", "e"] },
    { ...ok, tools: [{ name: "bad name!" }] },
    { ...ok, tools: [{ name: "a" }, { name: "a" }] },
    { ...ok, toolChoice: "auto" },
    { ...ok, tools: [{ name: "a" }], toolChoice: { name: "b" } },
    { ...ok, responseFormat: { type: "xml" } },
    { ...ok, responseFormat: { type: "json_schema" } },
    { model: "m", messages: [{ role: "tool", content: "r" }, { role: "user", content: "x" }] },
    { model: "m", messages: [{ role: "user", content: "x", toolCalls: [] }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "image", mimeType: "image/svg+xml", data: "AAAA" }] }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "not base64!!" }] }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "image_url", url: "http://insecure.test/a.png" }] }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "video" }] }] }
  ];
  for (const input of bad) {
    assert.throws(() => normalizeGenerateRequest(input), (e) => e instanceof ProviderError && [ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED].includes(e.kind), JSON.stringify(input)?.slice(0, 80));
  }
});

test("audio input parts are reported as unsupported, not silently dropped", () => {
  assert.throws(
    () => normalizeGenerateRequest({ model: "m", messages: [{ role: "user", content: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }] }] }),
    (e) => e.kind === ErrorKind.UNSUPPORTED && e.message.includes("browser speech dictation")
  );
});

test("tool-call history and tool results validate", () => {
  const r = normalizeGenerateRequest({
    model: "m",
    messages: [
      { role: "user", content: "weather?" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "get_weather", arguments: { city: "Paris" } }] },
      { role: "tool", toolCallId: "c1", content: '{"temp":20}' }
    ],
    tools: [{ name: "get_weather", description: "d", parameters: { type: "object", properties: { city: { type: "string" } } } }],
    toolChoice: { name: "get_weather" }
  });
  assert.equal(r.messages[1].toolCalls[0].arguments.city, "Paris");
  assert.deepEqual(r.toolChoice, { name: "get_weather" });
});

test("the normalised request is detached from the caller's object", () => {
  const input = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const r = normalizeGenerateRequest(input);
  input.messages[0].content = "changed";
  assert.equal(r.messages[0].content, "hi");
});

/* ------------------------------ response helpers --------------------- */

test("tool arguments: valid, invalid and non-object JSON are all reported honestly", () => {
  assert.deepEqual(parseToolArguments('{"a":1}').arguments, { a: 1 });
  assert.equal(parseToolArguments("{not json").argumentsError, "Tool arguments were not valid JSON.");
  assert.equal(parseToolArguments("[1,2]").argumentsError, "Tool arguments were not a JSON object.");
  assert.deepEqual(parseToolArguments("").arguments, {});
  assert.deepEqual(parseToolArguments({ x: 1 }).arguments, { x: 1 });
});

test("usage: provider numbers are labelled, missing data is 'unavailable' (never zero)", () => {
  const u = providerUsage({ input: 10, output: 5 });
  assert.equal(u.totalTokens, 15);
  assert.equal(u.source, "provider");
  const none = providerUsage({});
  assert.equal(none.source, "unavailable");
  assert.equal(none.inputTokens, null);
  assert.equal(providerUsage({ input: -1, output: "x" }).source, "unavailable");
});
