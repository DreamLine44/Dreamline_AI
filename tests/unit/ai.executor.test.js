import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ErrorKind, ProviderError } from "../../src/ai/errors.js";
import { HealthMonitor } from "../../src/ai/health/HealthMonitor.js";
import { FallbackExecutor, RoutingFailure } from "../../src/ai/routing/FallbackExecutor.js";
import { collect, rejection } from "../helpers/fakeProviderServer.js";

const cand = (providerId, id, contextWindow) => ({ model: { providerId, id, ref: `${providerId}:${id}`, contextWindow } });
const E = (kind, extra = {}) => new ProviderError({ kind, providerId: "x", ...extra });

function rig({ config = {}, breaker = { failureThreshold: 3, cooldownMs: 1000 } } = {}) {
  const clock = { t: 1_000_000, delays: [], now() { return this.t; }, async sleep(ms, signal) { if (signal?.aborted) throw new Error("aborted"); this.delays.push(ms); this.t += ms; } };
  const health = new HealthMonitor({ now: () => clock.t, breaker });
  const executor = new FallbackExecutor({ health, clock, random: () => 0.5, config: { retryBaseDelayMs: 100, retryMaxDelayMs: 1000, ...config } });
  return { clock, health, executor };
}
// Each ref gets a script: values are returned, Errors are thrown, in order.
function scripted(scripts, clock, { duration = 10 } = {}) {
  const calls = [];
  const operation = async ({ candidate, timeoutMs }) => {
    const ref = candidate.model.ref;
    calls.push({ ref, timeoutMs });
    clock.t += duration;
    const step = scripts[ref]?.shift();
    if (step === undefined) throw new Error(`no script left for ${ref}`);
    if (step instanceof Error) throw step;
    return step;
  };
  return { operation, calls };
}
const OK = (text = "ok", extra = {}) => ({ text, ...extra });

/* ------------------------------- generate ----------------------------- */

test("the first healthy candidate answers; no fallback, one attempt, health recorded", async () => {
  const { executor, clock, health } = rig();
  const { operation, calls } = scripted({ "a:1": [OK("hi", { latencyMs: 42 })] }, clock);
  const out = await executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
  assert.equal(out.result.text, "hi");
  assert.equal(out.fallbackUsed, false);
  assert.deepEqual(out.attempts.map((a) => [a.ref, a.outcome]), [["a:1", "success"]]);
  assert.equal(calls.length, 1);
  assert.equal(health.snapshot().models["a:1"].ewmaLatencyMs, 42, "the adapter's measured latency is what health learns");
});

test("a transient failure is retried on the same model after a jittered backoff - that is not a fallback", async () => {
  const { executor, clock } = rig();
  const { operation } = scripted({ "a:1": [E(ErrorKind.SERVER_ERROR), OK()] }, clock);
  const out = await executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
  assert.equal(out.candidate.model.ref, "a:1");
  assert.equal(out.fallbackUsed, false);
  assert.deepEqual(clock.delays, [75], "base 100ms, equal jitter with random()=0.5 -> 75ms");
  assert.deepEqual(out.attempts.map((a) => a.outcome), ["failed", "success"]);
});

test("when retries are used up the next candidate is tried and the answer is flagged as a fallback", async () => {
  const { executor, clock } = rig({ config: { maxRetriesPerModel: 2 } });
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.TIMEOUT), E(ErrorKind.TIMEOUT), E(ErrorKind.TIMEOUT)], "b:2": [OK("from b")] }, clock);
  const out = await executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
  assert.equal(out.result.text, "from b");
  assert.equal(out.fallbackUsed, true);
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "a:1", "a:1", "b:2"]);
  assert.equal(clock.delays.length, 2, "two retries, two waits - and the delays grow");
  assert.ok(clock.delays[1] > clock.delays[0]);
});

test("rate limits fail over immediately instead of waiting on Retry-After", async () => {
  const short = rig();
  const shortScript = scripted({ "a:1": [E(ErrorKind.RATE_LIMIT, { retryAfterMs: 3000 })], "b:2": [OK("b")] }, short.clock);
  const out = await short.executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation: shortScript.operation });
  assert.equal(out.result.text, "b");
  assert.deepEqual(short.clock.delays, []);
  assert.deepEqual(shortScript.calls.map((c) => c.ref), ["a:1", "b:2"]);

  const long = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.RATE_LIMIT, { retryAfterMs: 120_000 })], "b:2": [OK("b")] }, long.clock);
  const longOut = await long.executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
  assert.equal(longOut.result.text, "b");
  assert.deepEqual(long.clock.delays, [], "no waiting at all");
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "b:2"]);
});

test("rate-limited free-model candidates continue past the legacy six-attempt limit", async () => {
  const { executor, clock } = rig();
  const candidates = Array.from({ length: 12 }, (_, index) => cand("unorouter", `model-${index}:free`));
  const scripts = Object.fromEntries(candidates.map((candidate, index) => [
    candidate.model.ref,
    [index === candidates.length - 1 ? OK("last free model") : E(ErrorKind.RATE_LIMIT, { retryAfterMs: 120_000 })]
  ]));
  const { operation, calls } = scripted(scripts, clock);

  const out = await executor.run({ candidates, operation });

  assert.equal(out.result.text, "last free model");
  assert.equal(out.fallbackUsed, true);
  assert.equal(calls.length, 12);
  assert.deepEqual(clock.delays, [], "each rate-limited candidate yields immediately to another compatible model");
});

test("a non-retryable but fallback-eligible failure moves straight to the next candidate with no retry", async () => {
  const { executor, clock } = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.AUTH, { status: 401 })], "b:2": [OK()] }, clock);
  const out = await executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "b:2"]);
  assert.deepEqual(clock.delays, []);
  assert.equal(out.attempts[0].status, 401);
});

test("a provider that just failed with auth is skipped for its other models (circuit open), without a wasted call", async () => {
  const { executor, clock } = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.AUTH)], "b:2": [OK()] }, clock);
  const out = await executor.run({ candidates: [cand("a", "1"), cand("a", "other"), cand("b", "2")], operation });
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "b:2"]);
  const skipped = out.attempts.find((a) => a.outcome === "skipped");
  assert.deepEqual({ ref: skipped.ref, why: skipped.reason }, { ref: "a:other", why: "provider_circuit_open" });
});

test("provider-specific invalid requests fall back, while blocked content stops immediately", async () => {
  {
    const { executor, clock } = rig();
    const { operation, calls } = scripted({ "a:1": [E(ErrorKind.INVALID_REQUEST)], "b:2": [OK("b")] }, clock);
    const out = await executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation });
    assert.equal(out.result.text, "b");
    assert.deepEqual(calls.map((c) => c.ref), ["a:1", "b:2"]);
  }
  {
    const { executor, clock } = rig();
    const { operation, calls } = scripted({ "a:1": [E(ErrorKind.CONTENT_FILTERED)], "b:2": [OK()] }, clock);
    const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation }));
    assert.ok(failure instanceof RoutingFailure);
    assert.equal(failure.reason, "terminal_error");
    assert.equal(failure.kind, ErrorKind.CONTENT_FILTERED);
    assert.equal(calls.length, 1, "blocked content is never retried elsewhere");
  }
});

test("a cancelled request stops at once and does not count against the provider's health", async () => {
  const { executor, clock, health } = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.CANCELLED)], "b:2": [OK()] }, clock);
  const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation }));
  assert.equal(failure.reason, "cancelled");
  assert.equal(calls.length, 1);
  assert.equal(health.snapshot().providers.a?.window.requests ?? 0, 0);
});

test("a context-length error skips every candidate that is not larger than the one that failed", async () => {
  const { executor, clock } = rig();
  const { operation, calls } = scripted({ "a:8k": [E(ErrorKind.CONTEXT_LENGTH)], "b:128k": [OK("big")] }, clock);
  const out = await executor.run({ candidates: [cand("a", "8k", 8000), cand("c", "4k", 4000), cand("d", "8k-again", 8000), cand("b", "128k", 128_000)], operation });
  assert.equal(out.result.text, "big");
  assert.deepEqual(calls.map((c) => c.ref), ["a:8k", "b:128k"]);
});

test("when every candidate fails the result is an honest RoutingFailure listing every attempt, and the loop is bounded", async () => {
  const { executor, clock } = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.SERVER_ERROR), E(ErrorKind.SERVER_ERROR)], "b:2": [E(ErrorKind.RATE_LIMIT, { retryAfterMs: 99_999 })], "c:3": [E(ErrorKind.NETWORK), E(ErrorKind.NETWORK)] }, clock);
  const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2"), cand("c", "3")], operation }));
  assert.equal(failure.reason, "candidates_exhausted");
  assert.equal(failure.kind, ErrorKind.NETWORK, "the last error is reported");
  assert.deepEqual(failure.attempts.map((a) => [a.ref, a.errorKind]), [["a:1", "server_error"], ["a:1", "server_error"], ["b:2", "rate_limit"], ["c:3", "network"], ["c:3", "network"]]);
  assert.equal(calls.length, 5);
});

test("the attempt limit stops a long chain of failures", async () => {
  const { executor, clock } = rig({ config: { maxAttempts: 3, maxRetriesPerModel: 5 } });
  const { operation, calls } = scripted({ "a:1": Array.from({ length: 10 }, () => E(ErrorKind.SERVER_ERROR)) }, clock);
  const failure = await rejection(executor.run({ candidates: [cand("a", "1")], operation }));
  assert.equal(failure.reason, "attempt_limit");
  assert.equal(calls.length, 3);
});

test("the total deadline bounds the whole call and each attempt gets only the time that is left", async () => {
  const { executor, clock } = rig({ config: { totalTimeoutMs: 1000, attemptTimeoutMs: 600, maxRetriesPerModel: 5 } });
  const { operation, calls } = scripted({ "a:1": Array.from({ length: 10 }, () => E(ErrorKind.TIMEOUT)) }, clock, { duration: 400 });
  const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation }));
  assert.ok(["deadline_exceeded", "candidates_exhausted"].includes(failure.reason), failure.reason);
  assert.equal(calls[0].timeoutMs, 600, "capped by the per-attempt timeout");
  assert.ok(calls.every((c) => c.timeoutMs <= 600));
  assert.ok(calls.at(-1).timeoutMs < 600, "later attempts only get what remains of the budget");
  assert.ok(clock.t - 1_000_000 <= 1000 + 400, "never runs far past the deadline");
});

test("the deadline also stops moving on to further candidates, and the last attempt gets only the time left", async () => {
  const { executor, clock } = rig({ config: { totalTimeoutMs: 1000, maxRetriesPerModel: 0, maxAttempts: 10 } });
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.SERVER_ERROR)], "b:2": [E(ErrorKind.SERVER_ERROR)], "c:3": [E(ErrorKind.SERVER_ERROR)], "d:4": [OK()] }, clock, { duration: 400 });
  const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2"), cand("c", "3"), cand("d", "4")], operation }));
  assert.equal(failure.reason, "deadline_exceeded");
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "b:2", "c:3"], "the fourth candidate is never started after the deadline");
  assert.deepEqual(calls.map((c) => c.timeoutMs), [1000, 600, 200], "each attempt is limited to what remains of the budget");
});

test("a pinned model (fallback disabled) is retried but never replaced", async () => {
  const { executor, clock } = rig();
  const { operation, calls } = scripted({ "a:1": [E(ErrorKind.SERVER_ERROR), E(ErrorKind.SERVER_ERROR)], "b:2": [OK()] }, clock);
  const failure = await rejection(executor.run({ candidates: [cand("a", "1"), cand("b", "2")], operation, fallback: false }));
  assert.equal(failure.reason, "pinned_model_failed");
  assert.deepEqual(calls.map((c) => c.ref), ["a:1", "a:1"]);
});

test("cancellation before the call, or during a backoff wait, ends it as cancelled", async () => {
  const { executor, clock } = rig();
  const pre = new AbortController();
  pre.abort();
  assert.equal((await rejection(executor.run({ candidates: [cand("a", "1")], operation: scripted({}, clock).operation, signal: pre.signal }))).reason, "cancelled");

  const ctl = new AbortController();
  const { operation } = scripted({ "a:1": [E(ErrorKind.SERVER_ERROR), OK()] }, clock);
  const racing = { ...clock, async sleep(ms, signal) { ctl.abort(); if (signal?.aborted) throw new Error("aborted"); } };
  const ex2 = new FallbackExecutor({ health: new HealthMonitor({ now: () => clock.t }), clock: racing, config: { retryBaseDelayMs: 100 } });
  assert.equal((await rejection(ex2.run({ candidates: [cand("a", "1")], operation, signal: ctl.signal }))).reason, "cancelled");
});

test("circuits opened by repeated failures steer later calls, and recovery lets the provider back in", async () => {
  const { executor, clock, health } = rig({ config: { maxRetriesPerModel: 0 } });
  const fails = { "a:1": Array.from({ length: 3 }, () => E(ErrorKind.SERVER_ERROR)), "b:2": [OK(), OK(), OK(), OK()] };
  const { operation, calls } = scripted(fails, clock);
  const list = [cand("a", "1"), cand("b", "2")];
  for (let i = 0; i < 3; i += 1) await executor.run({ candidates: list, operation });
  assert.equal(health.snapshot().providers.a.state, "open");
  const before = calls.length;
  const out = await executor.run({ candidates: list, operation });
  assert.equal(calls.length, before + 1, "provider a is not even called while its circuit is open");
  assert.equal(out.attempts[0].reason, "provider_circuit_open");

  clock.t += 1000;
  const { operation: op2, calls: calls2 } = scripted({ "a:1": [OK("recovered")] }, clock);
  const probe = await executor.run({ candidates: list, operation: op2 });
  assert.equal(probe.result.text, "recovered");
  assert.equal(calls2.length, 1);
  assert.equal(health.snapshot().providers.a.state, "closed");
});

/* ------------------------------- streaming ---------------------------- */

const text = (delta) => ({ type: "text", delta });
const done = (extra = {}) => ({ type: "done", response: { text: "ok", finishReason: "stop", latencyMs: 20, ...extra } });
// A script step is an array of events (optionally ending with an Error to throw) or an Error to throw immediately.
function streamOpen(scripts, clock) {
  const calls = [];
  const open = ({ candidate }) => {
    const ref = candidate.model.ref;
    calls.push(ref);
    const step = scripts[ref]?.shift();
    return (async function* () {
      clock.t += 5;
      if (step === undefined) throw new Error(`no script for ${ref}`);
      if (step instanceof Error) throw step;
      for (const item of step) {
        if (item instanceof Error) throw item;
        yield item;
      }
    })();
  };
  return { open, calls };
}

test("stream: events pass through unchanged and the final event carries the routing record", async () => {
  const { executor, clock } = rig();
  const { open } = streamOpen({ "a:1": [[text("Hel"), text("lo"), done()]] }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open }));
  assert.deepEqual(events.slice(0, 2), [text("Hel"), text("lo")]);
  const last = events.at(-1);
  assert.equal(last.type, "done");
  assert.equal(last.routing.fallbackUsed, false);
  assert.equal(last.routing.candidate.model.ref, "a:1");
  assert.equal(last.routing.attempts[0].outcome, "success");
});

test("stream: a failure BEFORE any content falls back invisibly - the consumer only sees the second answer", async () => {
  const { executor, clock } = rig({ config: { maxRetriesPerModel: 0 } });
  const { open, calls } = streamOpen({ "a:1": [E(ErrorKind.SERVER_ERROR)], "b:2": [[text("from b"), done()]] }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open }));
  assert.deepEqual(events.filter((e) => e.type === "text"), [text("from b")]);
  assert.equal(events.at(-1).routing.fallbackUsed, true);
  assert.deepEqual(calls, ["a:1", "b:2"]);
});

test("stream: a rate-limited model yields immediately to another candidate before output", async () => {
  const { executor, clock } = rig();
  const { open, calls } = streamOpen({
    "a:1": [E(ErrorKind.RATE_LIMIT, { retryAfterMs: 120_000 })],
    "b:2": [[text("from b"), done()]]
  }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open }));

  assert.deepEqual(events.filter((event) => event.type === "text"), [text("from b")]);
  assert.deepEqual(calls, ["a:1", "b:2"]);
  assert.deepEqual(clock.delays, []);
});

test("stream: a transient failure before any content is retried on the same model", async () => {
  const { executor, clock } = rig();
  const { open, calls } = streamOpen({ "a:1": [[E(ErrorKind.NETWORK)], [text("ok"), done()]] }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1")], open }));
  assert.deepEqual(calls, ["a:1", "a:1"]);
  assert.equal(events.at(-1).routing.fallbackUsed, false);
});

test("stream: once content has been delivered, an error is final - no retry, no fallback, flagged as partial", async () => {
  const { executor, clock, health } = rig({ config: { maxRetriesPerModel: 3 } });
  const { open, calls } = streamOpen({ "a:1": [[text("part"), E(ErrorKind.SERVER_ERROR)]], "b:2": [[text("never"), done()]] }, clock);
  const seen = [];
  const failure = await rejection((async () => { for await (const e of executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open })) seen.push(e); })());
  assert.deepEqual(seen, [text("part")], "what was already delivered stays delivered");
  assert.equal(failure.reason, "stream_interrupted");
  assert.equal(failure.partial, true);
  assert.equal(failure.attempts[0].reason, "after_partial_output");
  assert.deepEqual(calls, ["a:1"]);
  assert.equal(health.snapshot().models["a:1"].totals.failures, 1, "the provider is still held to account");
});

test("stream: a stream that ends without a final event counts as invalid_response and fails over", async () => {
  const { executor, clock } = rig({ config: { maxRetriesPerModel: 0 } });
  const { open } = streamOpen({ "a:1": [[]], "b:2": [[done()]] }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open }));
  assert.equal(events.at(-1).routing.candidate.model.ref, "b:2");
  assert.equal(events.at(-1).routing.attempts[0].errorKind, ErrorKind.INVALID_RESPONSE);
});

test("stream: provider-specific invalid requests fall back and exhaustion stays bounded", async () => {
  const { executor, clock } = rig();
  const { open, calls } = streamOpen({ "a:1": [E(ErrorKind.INVALID_REQUEST)], "b:2": [[done()]] }, clock);
  const events = await collect(executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open }));
  assert.equal(events.at(-1).routing.candidate.model.ref, "b:2");
  assert.deepEqual(calls, ["a:1", "b:2"]);

  const r2 = rig({ config: { maxRetriesPerModel: 0 } });
  const s2 = streamOpen({ "a:1": [E(ErrorKind.TIMEOUT)], "b:2": [E(ErrorKind.TIMEOUT)] }, r2.clock);
  assert.equal((await rejection(collect(r2.executor.runStream({ candidates: [cand("a", "1"), cand("b", "2")], open: s2.open })))).reason, "candidates_exhausted");
});

test("stream: a consumer that stops reading gives back a recovery probe permit instead of leaking it", async () => {
  const { executor, clock, health } = rig({ breaker: { failureThreshold: 1, cooldownMs: 1000 } });
  health.beforeAttempt("a", "a:1").failure(E(ErrorKind.SERVER_ERROR));
  clock.t += 1000;
  const { open } = streamOpen({ "a:1": [[text("one"), text("two"), done()]] }, clock);
  for await (const e of executor.runStream({ candidates: [cand("a", "1")], open })) { if (e.type === "text") break; }
  const next = health.beforeAttempt("a", "a:1");
  assert.equal(next.allowed, true, "the abandoned probe did not leave the circuit stuck");
  assert.equal(next.probe, true);
});
