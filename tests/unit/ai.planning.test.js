import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { fitMessages } from "../../src/ai/context/fitContext.js";
import { Complexity, TaskType, classifyTask } from "../../src/ai/routing/classifyTask.js";
import { estimateCostUsd, estimateMessageTokens, estimateMessagesTokens, estimateTokens, resolveUsage } from "../../src/ai/usage/estimate.js";
import { providerUsage, unavailableUsage } from "../../src/ai/response.js";

const user = (content) => ({ role: "user", content });
const asst = (content, toolCalls) => ({ role: "assistant", content, ...(toolCalls ? { toolCalls } : {}) });
const tool = (id, content = "r") => ({ role: "tool", toolCallId: id, content });
const call = (id) => ({ id, name: "t", arguments: { a: 1 } });

/* ------------------------------ estimation ---------------------------- */

test("token estimates: ~4 chars per token for ASCII, ~1 per character otherwise, images counted", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("日本語"), 3);
  const withImage = { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/png", data: "AAAA" }] };
  assert.ok(estimateMessageTokens(withImage) > 800);
  assert.ok(estimateMessageTokens(asst("", [call("c1")])) > estimateMessageTokens(asst("")), "tool calls cost tokens");
  assert.equal(estimateMessagesTokens([user("abcd"), user("abcd")]), 2 * (4 + 1));
});

test("resolved usage: complete provider numbers are kept; anything else becomes a fully labelled estimate", () => {
  const given = resolveUsage(providerUsage({ input: 10, output: 5 }), { inputEstimate: 999, outputText: "ignored" });
  assert.deepEqual({ i: given.inputTokens, o: given.outputTokens, s: given.source }, { i: 10, o: 5, s: "provider" });

  const est = resolveUsage(unavailableUsage(), { inputEstimate: 100, outputText: "abcdefgh" });
  assert.deepEqual({ i: est.inputTokens, o: est.outputTokens, t: est.totalTokens, s: est.source }, { i: 100, o: 2, t: 102, s: "estimated" });

  const partial = resolveUsage({ inputTokens: 10, outputTokens: null, totalTokens: 10, source: "provider" }, { inputEstimate: 50, outputText: "abcd" });
  assert.equal(partial.source, "estimated", "a half-reported record is not passed off as provider data");
  assert.equal(partial.inputTokens, 50);
});

test("cost is only estimated when the provider published prices; otherwise it is explicitly unknown", () => {
  const priced = { pricing: { inputPerMillionTokens: 3, outputPerMillionTokens: 15 } };
  const c = estimateCostUsd(priced, { inputTokens: 1000, outputTokens: 500, source: "provider" });
  assert.deepEqual(c, { usd: 0.0105, source: "estimated_from_provider_pricing" });
  assert.equal(estimateCostUsd(priced, { inputTokens: 1000, outputTokens: 500, source: "estimated" }).source, "estimated_from_estimated_tokens");
  assert.deepEqual(estimateCostUsd({}, { inputTokens: 1, outputTokens: 1 }), { usd: null, source: "unknown" });
  assert.deepEqual(estimateCostUsd(priced, { inputTokens: null, outputTokens: 1 }), { usd: null, source: "unknown" });
  assert.deepEqual(estimateCostUsd({ pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 } }, { inputTokens: 5, outputTokens: 5, source: "provider" }).usd, 0, "free models cost zero, not unknown");
});

/* ------------------------------ classification ------------------------ */

test("task classification is a transparent heuristic", () => {
  const c = (text) => classifyTask({ messages: [user(text)] });
  assert.deepEqual(c("What's the capital of France?"), { type: "general", complexity: "low", source: "heuristic", signals: [] });
  assert.equal(c("Why does this throw?\n```js\nconst x = null; x.y\n```").type, TaskType.CODING);
  assert.equal(c("I get a syntax error in my python function after the refactor").type, TaskType.CODING);
  assert.equal(c("Analyze the trade-offs and compare the two architecture options step by step").type, TaskType.REASONING);
  assert.equal(c("hello").complexity, Complexity.LOW);
  assert.equal(c("x ".repeat(1000)).complexity, Complexity.MEDIUM);
  assert.equal(c("y ".repeat(4000)).complexity, Complexity.HIGH);
  assert.equal(c("Analyze, compare, evaluate and prove this plan and strategy").complexity, Complexity.HIGH);
});

test("an explicit task from the caller wins and is labelled as such", () => {
  const t = classifyTask({ messages: [user("hello")], explicit: { type: "coding", complexity: "high" } });
  assert.deepEqual({ type: t.type, complexity: t.complexity, source: t.source }, { type: "coding", complexity: "high", source: "caller" });
  const bad = classifyTask({ messages: [user("hello")], explicit: { type: "nonsense", complexity: "extreme" } });
  assert.equal(bad.type, "general", "unknown values fall back to the heuristic");
});

/* ------------------------------ context fitting ----------------------- */

const big = (n) => "x".repeat(n * 4);

test("nothing is dropped when the conversation fits", () => {
  const msgs = [{ role: "system", content: "s" }, user("a"), asst("b"), user("c")];
  const r = fitMessages(msgs, { budgetTokens: 10_000 });
  assert.equal(r.trimmed, 0);
  assert.equal(r.fits, true);
  assert.deepEqual(r.messages, msgs);
});

test("the oldest turns are dropped first; system messages and the latest turn are always kept", () => {
  const msgs = [{ role: "system", content: "sys" }, user(big(100)), asst(big(100)), user(big(100)), asst(big(100)), user("latest")];
  const r = fitMessages(msgs, { budgetTokens: 250 });
  assert.equal(r.messages[0].role, "system");
  assert.equal(r.messages.at(-1).content, "latest");
  assert.ok(r.trimmed >= 2);
  assert.equal(r.messages[1].role, "user", "the visible conversation starts with a user message");
  assert.equal(r.fits, true);
});

test("a tool call is never separated from its results", () => {
  const msgs = [user(big(50)), asst("", [call("c1"), call("c2")]), tool("c1", big(50)), tool("c2", big(50)), asst(big(10)), user("next")];
  for (const budget of [100, 200, 300, 400]) {
    const { messages } = fitMessages(msgs, { budgetTokens: budget });
    const calls = new Set(messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)));
    for (const m of messages.filter((x) => x.role === "tool")) assert.ok(calls.has(m.toolCallId), `orphaned tool result at budget ${budget}`);
    for (const id of calls) assert.ok(messages.some((m) => m.role === "tool" && m.toolCallId === id), `call without result at budget ${budget}`);
    assert.equal(messages.at(-1).content, "next");
  }
});

test("the live turn is protected: an agent loop ending in tool results keeps the question, the calls and every result", () => {
  const msgs = [
    { role: "system", content: "sys" },
    user(big(200)), asst(big(200)),
    user("what is the weather in two cities?"),
    asst("", [call("c1"), call("c2")]), tool("c1", big(60)), tool("c2", big(60))
  ];
  const { messages, fits } = fitMessages(msgs, { budgetTokens: 400 });
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool", "tool"]);
  assert.equal(messages[1].content, "what is the weather in two cities?");
  assert.ok(messages.slice(2).every((m) => m.role === "tool" || m.toolCalls), "no result was orphaned");
  assert.equal(fits, true);
  const tight = fitMessages(msgs, { budgetTokens: 50 });
  assert.deepEqual(tight.messages.map((m) => m.role), ["system", "user", "assistant", "tool", "tool"], "even when it cannot fit, the live turn stays whole");
  assert.equal(tight.fits, false);
});

test("a conversation with no user message at all is never trimmed (nothing safe to drop)", () => {
  const msgs = [asst("", [call("c1")]), tool("c1", big(500))];
  const r = fitMessages(msgs, { budgetTokens: 10 });
  assert.equal(r.messages.length, 2);
  assert.equal(r.fits, false);
});

test("when even the latest turn cannot fit, it is kept and 'fits' is false (the caller must pick another model)", () => {
  const r = fitMessages([user(big(1000))], { budgetTokens: 100 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.fits, false);
});

test("leading assistant/tool turns are dropped so the conversation starts with the user", () => {
  const msgs = [user(big(100)), asst("reply"), user("q2"), asst("a2"), user("q3")];
  const r = fitMessages(msgs, { budgetTokens: 60 });
  assert.equal(r.messages[0].role, "user");
});
