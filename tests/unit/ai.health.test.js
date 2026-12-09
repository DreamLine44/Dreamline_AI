import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ErrorKind, ProviderError } from "../../src/ai/errors.js";
import { BreakerState, CircuitBreaker } from "../../src/ai/health/CircuitBreaker.js";
import { HealthMonitor } from "../../src/ai/health/HealthMonitor.js";
import { abortableSleep, computeRetryDelay } from "../../src/ai/routing/backoff.js";
import { rejection } from "../helpers/fakeProviderServer.js";

const makeClock = () => ({ t: 1_000_000, now() { return this.t; }, advance(ms) { this.t += ms; } });
const err = (kind, extra = {}) => new ProviderError({ kind, ...extra });

/* ------------------------------ circuit breaker ----------------------- */

test("breaker: opens after consecutive failures, refuses calls, success resets the count", () => {
  const c = makeClock();
  const b = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000, now: () => c.now() });
  b.failure(); b.failure();
  assert.equal(b.snapshot().state, BreakerState.CLOSED);
  b.success();
  b.failure(); b.failure();
  assert.equal(b.snapshot().state, BreakerState.CLOSED, "a success in between resets the streak");
  b.failure();
  assert.equal(b.snapshot().state, BreakerState.OPEN);
  const denied = b.allow();
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAt, c.now() + 1000);
});

test("breaker: after the cooldown exactly one probe is allowed; success closes it and records recovery", () => {
  const c = makeClock();
  const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, now: () => c.now() });
  b.failure("x");
  c.advance(1000);
  assert.equal(b.snapshot().state, BreakerState.HALF_OPEN);
  const probe = b.allow();
  assert.deepEqual({ a: probe.allowed, p: probe.probe }, { a: true, p: true });
  assert.equal(b.allow().allowed, false, "a second request must wait for the probe's verdict");
  b.success();
  const s = b.snapshot();
  assert.equal(s.state, BreakerState.CLOSED);
  assert.equal(s.lastRecoveredAt, c.now());
  assert.equal(b.allow().allowed, true);
});

test("breaker: a failed probe re-opens with a doubled cooldown, capped at the maximum", () => {
  const c = makeClock();
  const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 1000, maxCooldownMs: 3000, now: () => c.now() });
  b.failure();
  const waits = [];
  for (let i = 0; i < 4; i += 1) {
    c.advance(10_000);
    assert.equal(b.allow().probe, true);
    b.failure();
    waits.push(b.snapshot().openUntil - c.now());
  }
  assert.deepEqual(waits, [2000, 3000, 3000, 3000]);
});

test("breaker: trip opens at once; releaseProbe returns an unused probe permit", () => {
  const c = makeClock();
  const b = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 1000, now: () => c.now() });
  b.trip(60_000, "auth");
  assert.equal(b.snapshot().state, BreakerState.OPEN);
  assert.equal(b.snapshot().lastReason, "auth");
  c.advance(60_000);
  assert.equal(b.allow().probe, true);
  b.releaseProbe();
  assert.equal(b.allow().probe, true, "the permit was given back");
});

/* ------------------------------ backoff ------------------------------- */

test("retry delay: exponential growth with jitter inside its bounds, and a hard cap", () => {
  const lo = (attempt) => computeRetryDelay({ attempt, baseMs: 500, maxMs: 4000, random: () => 0 });
  const hi = (attempt) => computeRetryDelay({ attempt, baseMs: 500, maxMs: 4000, random: () => 1 });
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(lo), [250, 500, 1000, 2000, 2000, 2000]);
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(hi), [500, 1000, 2000, 4000, 4000, 4000]);
  const spread = new Set(Array.from({ length: 50 }, () => computeRetryDelay({ attempt: 2, baseMs: 500, maxMs: 4000 })));
  assert.ok(spread.size > 5, "real jitter produces different delays");
});

test("retry delay: Retry-After is honoured but a very long wait means 'fail over instead'", () => {
  assert.equal(computeRetryDelay({ attempt: 0, baseMs: 500, retryAfterMs: 3000, random: () => 0 }), 3000);
  assert.equal(computeRetryDelay({ attempt: 0, baseMs: 500, retryAfterMs: 100, random: () => 1 }), 500, "never shorter than our own backoff");
  assert.equal(computeRetryDelay({ attempt: 0, retryAfterMs: 60_000, maxRetryAfterMs: 15_000 }), null);
});

test("abortable sleep resolves, and rejects as cancelled when the caller aborts", async () => {
  await abortableSleep(5);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 10);
  const e = await rejection(abortableSleep(5000, ctl.signal));
  assert.equal(e.kind, ErrorKind.CANCELLED);
  const pre = new AbortController();
  pre.abort();
  assert.equal((await rejection(abortableSleep(5000, pre.signal))).kind, ErrorKind.CANCELLED);
});

/* ------------------------------ health monitor ------------------------ */

function monitor(options = {}) {
  const c = makeClock();
  const m = new HealthMonitor({ now: () => c.now(), breaker: { failureThreshold: 3, cooldownMs: 1000, maxCooldownMs: 8000 }, ...options });
  return { c, m };
}
const attempt = (m, p, ref) => { const permit = m.beforeAttempt(p, ref); assert.equal(permit.allowed, true, `expected ${ref} to be allowed: ${permit.reason}`); return permit; };

test("successes and failures feed the window statistics; a permit reports only once", () => {
  const { m } = monitor();
  attempt(m, "groq", "groq:a").success({ latencyMs: 200 });
  attempt(m, "groq", "groq:a").success({ latencyMs: 400 });
  const p = attempt(m, "groq", "groq:a");
  p.failure(err(ErrorKind.TIMEOUT), { latencyMs: 5000 });
  p.failure(err(ErrorKind.TIMEOUT));
  p.success({ latencyMs: 1 });
  const snap = m.snapshot().providers.groq;
  assert.equal(snap.window.requests, 3, "extra reports from the same permit are ignored");
  assert.equal(snap.window.successRate, 0.667);
  assert.equal(snap.window.timeouts, 1);
  assert.equal(snap.window.medianLatencyMs, 300);
  assert.equal(snap.totals.byKind.timeout, 1);
  assert.equal(snap.lastError.kind, "timeout");
});

test("service-level failures open the PROVIDER breaker: all its models are refused, other providers are unaffected", () => {
  const { m } = monitor();
  for (const kind of [ErrorKind.NETWORK, ErrorKind.TIMEOUT, ErrorKind.SERVER_ERROR]) attempt(m, "groq", "groq:a").failure(err(kind));
  const denied = m.beforeAttempt("groq", "groq:other-model");
  assert.deepEqual({ ok: denied.allowed, why: denied.reason }, { ok: false, why: "provider_circuit_open" });
  assert.equal(m.beforeAttempt("gemini", "gemini:x").allowed, true);
  assert.equal(m.peek("groq", "groq:a").available, false);
  assert.equal(m.snapshot().providers.groq.state, "open");
});

test("recovery: after the cooldown one probe goes through; success closes the circuit", () => {
  const { c, m } = monitor();
  for (let i = 0; i < 3; i += 1) attempt(m, "groq", "groq:a").failure(err(ErrorKind.SERVER_ERROR));
  c.advance(1000);
  assert.equal(m.peek("groq", "groq:a").recovering, true);
  const probe = attempt(m, "groq", "groq:a");
  assert.equal(probe.probe, true);
  assert.equal(m.beforeAttempt("groq", "groq:b").allowed, false, "only one probe at a time");
  probe.success({ latencyMs: 100 });
  assert.equal(m.snapshot().providers.groq.state, "closed");
  assert.ok(m.snapshot().providers.groq.breaker.lastRecoveredAt);
  assert.equal(m.beforeAttempt("groq", "groq:b").allowed, true);
});

test("a failed probe re-opens the circuit and a cancelled probe gives the permit back", () => {
  const { c, m } = monitor();
  for (let i = 0; i < 3; i += 1) attempt(m, "groq", "groq:a").failure(err(ErrorKind.NETWORK));
  c.advance(1000);
  attempt(m, "groq", "groq:a").failure(err(ErrorKind.NETWORK));
  assert.equal(m.beforeAttempt("groq", "groq:a").allowed, false);
  assert.equal(m.snapshot().providers.groq.breaker.trips, 2);
  c.advance(2000);
  attempt(m, "groq", "groq:a").cancel();
  assert.equal(m.beforeAttempt("groq", "groq:a").probe, true, "the cancelled probe did not use up the permit");
});

test("rate limits cool down only that model, honouring Retry-After", () => {
  const { c, m } = monitor();
  attempt(m, "groq", "groq:a").failure(err(ErrorKind.RATE_LIMIT, { retryAfterMs: 4000 }));
  const denied = m.beforeAttempt("groq", "groq:a");
  assert.deepEqual({ ok: denied.allowed, why: denied.reason, at: denied.retryAt }, { ok: false, why: "rate_limited", at: c.now() + 4000 });
  assert.equal(m.beforeAttempt("groq", "groq:b").allowed, true, "other models of the provider keep working");
  c.advance(4000);
  attempt(m, "groq", "groq:a").success({ latencyMs: 1 });
  attempt(m, "groq", "groq:c").failure(err(ErrorKind.RATE_LIMIT));
  assert.equal(m.beforeAttempt("groq", "groq:c").retryAt, c.now() + 10_000, "default cooldown when no Retry-After is given");
  assert.equal(m.snapshot().providers.groq.window.rateLimits, 2);
});

test("quota, auth and region failures trip the whole provider for a long cooldown", () => {
  for (const kind of [ErrorKind.QUOTA, ErrorKind.AUTH, ErrorKind.UNAVAILABLE]) {
    const { c, m } = monitor();
    attempt(m, "groq", "groq:a").failure(err(kind));
    const denied = m.beforeAttempt("groq", "groq:z");
    assert.equal(denied.reason, "provider_circuit_open", kind);
    assert.ok(denied.retryAt - c.now() >= 10 * 60_000, `${kind}: long cooldown`);
    assert.equal(m.beforeAttempt("openrouter", "openrouter:z").allowed, true);
  }
});

test("a missing model trips only that model; a misbehaving model trips only after repeated invalid responses", () => {
  const { m } = monitor();
  attempt(m, "groq", "groq:gone").failure(err(ErrorKind.MODEL_NOT_FOUND));
  assert.equal(m.beforeAttempt("groq", "groq:gone").reason, "model_circuit_open");
  assert.equal(m.beforeAttempt("groq", "groq:fine").allowed, true);

  for (let i = 0; i < 3; i += 1) attempt(m, "groq", "groq:odd").failure(err(ErrorKind.INVALID_RESPONSE));
  assert.equal(m.beforeAttempt("groq", "groq:odd").reason, "model_circuit_open");
  assert.equal(m.snapshot().providers.groq.state, "closed", "one bad model does not condemn the provider");
});

test("request-specific errors never count against health", () => {
  const { m } = monitor();
  for (const kind of [ErrorKind.CONTEXT_LENGTH, ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED, ErrorKind.CONTENT_FILTERED, ErrorKind.CANCELLED]) {
    for (let i = 0; i < 6; i += 1) attempt(m, "groq", "groq:a").failure(err(kind));
  }
  assert.equal(m.snapshot().providers.groq.state, "closed");
  assert.equal(m.snapshot().providers.groq.window.requests, 0);
  assert.equal(m.beforeAttempt("groq", "groq:a").allowed, true);
});

test("a half-open probe ending in a request-specific error returns its permit", () => {
  const { c, m } = monitor();
  for (let i = 0; i < 3; i += 1) attempt(m, "groq", "groq:a").failure(err(ErrorKind.SERVER_ERROR));
  c.advance(1000);
  attempt(m, "groq", "groq:a").failure(err(ErrorKind.INVALID_REQUEST));
  assert.equal(m.beforeAttempt("groq", "groq:a").probe, true);
});

test("routing stats stay unknown until enough samples exist; latency is smoothed", () => {
  const { m } = monitor({ minSamples: 3 });
  attempt(m, "groq", "groq:a").success({ latencyMs: 1000 });
  assert.equal(m.routingStats("groq", "groq:a").successRate, null);
  attempt(m, "groq", "groq:a").success({ latencyMs: 2000 });
  attempt(m, "groq", "groq:a").failure(err(ErrorKind.TIMEOUT), { latencyMs: 9000 });
  const s = m.routingStats("groq", "groq:a");
  assert.equal(s.successRate, 0.667);
  assert.equal(s.latencyMs, 1300, "EWMA of 1000 then 2000 with alpha 0.3");
  assert.equal(m.routingStats("never", "never:seen").latencyMs, null);
});

test("old samples age out of the window", () => {
  const { c, m } = monitor({ windowMs: 60_000 });
  attempt(m, "groq", "groq:a").success({ latencyMs: 10 });
  c.advance(61_000);
  attempt(m, "groq", "groq:a").success({ latencyMs: 10 });
  assert.equal(m.snapshot().providers.groq.window.requests, 1);
  assert.equal(m.snapshot().providers.groq.totals.requests, 2, "lifetime totals are kept");
});

test("a failed model never reports a stale cooldown after it succeeds again", () => {
  const { c, m } = monitor();
  attempt(m, "groq", "groq:a").failure(err(ErrorKind.RATE_LIMIT, { retryAfterMs: 1000 }));
  c.advance(1000);
  attempt(m, "groq", "groq:a").success({ latencyMs: 5 });
  assert.equal(m.snapshot().models["groq:a"].rateLimitedUntil, undefined);
});
