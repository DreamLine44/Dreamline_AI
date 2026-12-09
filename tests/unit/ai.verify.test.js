import assert from "node:assert/strict";
import test from "node:test";
import { verifyResponse } from "../../src/ai/verify.js";

const request = { messages: [{ role: "user", content: "Say hello." }] };

test("an empty response cut off by the output limit is rejected for fallback", () => {
  const result = verifyResponse(request, { text: "", toolCalls: [], finishReason: "length" });

  assert.deepEqual(result, {
    ok: false,
    empty: true,
    issues: ["The model returned an empty answer."]
  });
});

test("a non-empty truncated response remains usable", () => {
  const result = verifyResponse(request, { text: "Hello", toolCalls: [], finishReason: "length" });

  assert.equal(result.ok, true);
  assert.equal(result.empty, false);
});

test("a content-filtered finish reason is rejected explicitly", () => {
  const result = verifyResponse(request, { text: "", toolCalls: [], finishReason: "content_filter" });

  assert.equal(result.ok, false);
  assert.equal(result.empty, true);
  assert.equal(result.kind, "content_filtered");
  assert.match(result.issues[0], /content filtering/);
});
