import { ErrorKind } from "../errors.js";
import { BreakerState, CircuitBreaker } from "./CircuitBreaker.js";

// Tracks how each provider and model is behaving and decides whether a call may be attempted.
//
// What counts against what:
//   network, timeout, server_error      -> provider breaker (the service itself looks unhealthy)
//   invalid_response                    -> model breaker (this model misbehaves)
//   rate_limit                          -> cooldown on that model, honouring Retry-After; no breaker
//   quota, auth, unavailable            -> provider tripped for a long cooldown (retrying is pointless)
//   model_not_found                     -> model tripped for a long cooldown
//   context_length, invalid_request, unsupported, content_filtered, cancelled
//                                       -> about the REQUEST, not the provider: no health impact
// State is in memory: it resets on restart and is not shared between instances.

const PROVIDER_FAILURES = new Set([ErrorKind.NETWORK, ErrorKind.TIMEOUT, ErrorKind.SERVER_ERROR]);
const EWMA_ALPHA = 0.3;

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

class Entity {
  constructor(breakerOptions) {
    this.breaker = new CircuitBreaker(breakerOptions);
    this.samples = []; // { t, ok, latencyMs?, kind? }
    this.ewmaLatencyMs = null;
    this.lastError = undefined;
    this.lastSuccessAt = undefined;
    this.cooldownUntil = 0;
    this.totals = { requests: 0, successes: 0, failures: 0, byKind: {} };
  }
}

export class HealthMonitor {
  #providers = new Map();
  #models = new Map();

  constructor({
    now = Date.now,
    breaker = {},
    windowMs = 15 * 60_000,
    maxSamples = 200,
    minSamples = 5,
    rateLimitDefaultCooldownMs = 10_000,
    quotaCooldownMs = 15 * 60_000,
    authCooldownMs = 10 * 60_000,
    unavailableCooldownMs = 30 * 60_000,
    modelNotFoundCooldownMs = 60 * 60_000
  } = {}) {
    this.now = now;
    this.options = { windowMs, maxSamples, minSamples, rateLimitDefaultCooldownMs, quotaCooldownMs, authCooldownMs, unavailableCooldownMs, modelNotFoundCooldownMs };
    this.providerBreakerOptions = { failureThreshold: 5, cooldownMs: 30_000, maxCooldownMs: 300_000, ...breaker, now };
    this.modelBreakerOptions = { ...this.providerBreakerOptions, failureThreshold: Math.min(3, this.providerBreakerOptions.failureThreshold) };
  }

  #provider(id) {
    if (!this.#providers.has(id)) this.#providers.set(id, new Entity(this.providerBreakerOptions));
    return this.#providers.get(id);
  }
  #model(ref) {
    if (!this.#models.has(ref)) this.#models.set(ref, new Entity(this.modelBreakerOptions));
    return this.#models.get(ref);
  }

  /**
   * Asks permission to call a model. If allowed, the caller MUST report the outcome through
   * exactly one of permit.success / permit.failure / permit.cancel (extra calls are ignored).
   */
  beforeAttempt(providerId, modelRef) {
    const provider = this.#provider(providerId);
    const model = this.#model(modelRef);
    const now = this.now();

    if (now < model.cooldownUntil) return { allowed: false, reason: "rate_limited", retryAt: model.cooldownUntil };

    const pb = provider.breaker.allow();
    if (!pb.allowed) return { allowed: false, reason: "provider_circuit_open", retryAt: pb.retryAt };
    const mb = model.breaker.allow();
    if (!mb.allowed) {
      if (pb.probe) provider.breaker.releaseProbe();
      return { allowed: false, reason: "model_circuit_open", retryAt: mb.retryAt };
    }

    let finished = false;
    const once = (fn) => (...args) => {
      if (finished) return;
      finished = true;
      fn(...args);
    };
    return {
      allowed: true,
      probe: pb.probe || mb.probe,
      success: once(({ latencyMs } = {}) => this.#recordSuccess(provider, model, latencyMs)),
      failure: once((error, { latencyMs } = {}) => this.#recordFailure(provider, model, error, latencyMs)),
      cancel: once(() => {
        if (pb.probe) provider.breaker.releaseProbe();
        if (mb.probe) model.breaker.releaseProbe();
      })
    };
  }

  #push(entity, sample) {
    const now = this.now();
    entity.samples.push(sample);
    if (entity.samples.length > this.options.maxSamples) entity.samples.shift();
    const cutoff = now - this.options.windowMs;
    while (entity.samples.length && entity.samples[0].t < cutoff) entity.samples.shift();
  }

  #recordSuccess(provider, model, latencyMs) {
    const t = this.now();
    for (const e of [provider, model]) {
      this.#push(e, { t, ok: true, latencyMs });
      e.breaker.success();
      e.lastSuccessAt = t;
      e.totals.requests += 1;
      e.totals.successes += 1;
      if (Number.isFinite(latencyMs)) e.ewmaLatencyMs = e.ewmaLatencyMs === null ? latencyMs : Math.round(EWMA_ALPHA * latencyMs + (1 - EWMA_ALPHA) * e.ewmaLatencyMs);
    }
    model.cooldownUntil = 0;
  }

  #recordFailure(provider, model, error, latencyMs) {
    const t = this.now();
    const kind = error?.kind ?? ErrorKind.UNKNOWN;
    const o = this.options;

    // Request-specific problems say nothing about provider health.
    if ([ErrorKind.CONTEXT_LENGTH, ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED, ErrorKind.CONTENT_FILTERED, ErrorKind.CANCELLED, ErrorKind.UNKNOWN].includes(kind)) {
      provider.breaker.releaseProbe();
      model.breaker.releaseProbe();
      return;
    }

    for (const e of [provider, model]) {
      this.#push(e, { t, ok: false, kind, latencyMs });
      e.lastError = { kind, at: t };
      e.totals.requests += 1;
      e.totals.failures += 1;
      e.totals.byKind[kind] = (e.totals.byKind[kind] ?? 0) + 1;
    }

    if (PROVIDER_FAILURES.has(kind)) {
      provider.breaker.failure(kind);
      model.breaker.releaseProbe();
    } else if (kind === ErrorKind.INVALID_RESPONSE) {
      model.breaker.failure(kind);
      provider.breaker.releaseProbe();
    } else if (kind === ErrorKind.RATE_LIMIT) {
      const wait = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : o.rateLimitDefaultCooldownMs;
      model.cooldownUntil = Math.max(model.cooldownUntil, t + wait);
      provider.breaker.releaseProbe();
      model.breaker.releaseProbe();
    } else if (kind === ErrorKind.QUOTA) {
      provider.breaker.trip(o.quotaCooldownMs, kind);
      model.breaker.releaseProbe();
    } else if (kind === ErrorKind.AUTH) {
      provider.breaker.trip(o.authCooldownMs, kind);
      model.breaker.releaseProbe();
    } else if (kind === ErrorKind.UNAVAILABLE) {
      provider.breaker.trip(o.unavailableCooldownMs, kind);
      model.breaker.releaseProbe();
    } else if (kind === ErrorKind.MODEL_NOT_FOUND) {
      model.breaker.trip(o.modelNotFoundCooldownMs, kind);
      provider.breaker.releaseProbe();
    }
  }

  #window(entity) {
    const cutoff = this.now() - this.options.windowMs;
    const live = entity.samples.filter((s) => s.t >= cutoff);
    const failures = live.filter((s) => !s.ok);
    const count = (kind) => failures.filter((s) => s.kind === kind).length;
    return {
      requests: live.length,
      successRate: live.length ? Number(((live.length - failures.length) / live.length).toFixed(3)) : null,
      timeouts: count(ErrorKind.TIMEOUT),
      rateLimits: count(ErrorKind.RATE_LIMIT),
      quotaFailures: count(ErrorKind.QUOTA),
      authFailures: count(ErrorKind.AUTH),
      serverErrors: count(ErrorKind.SERVER_ERROR),
      networkErrors: count(ErrorKind.NETWORK),
      medianLatencyMs: median(live.filter((s) => s.ok && Number.isFinite(s.latencyMs)).map((s) => s.latencyMs))
    };
  }

  #view(entity, now) {
    const b = entity.breaker.snapshot();
    return {
      state: b.state,
      breaker: { consecutiveFailures: b.consecutiveFailures, openUntil: b.openUntil, reason: b.lastReason, trips: b.trips, lastRecoveredAt: b.lastRecoveredAt },
      rateLimitedUntil: entity.cooldownUntil > now ? entity.cooldownUntil : undefined,
      ewmaLatencyMs: entity.ewmaLatencyMs,
      lastError: entity.lastError,
      lastSuccessAt: entity.lastSuccessAt,
      window: this.#window(entity),
      totals: { ...entity.totals, byKind: { ...entity.totals.byKind } }
    };
  }

  /** Read-only diagnostics. Never contains credentials. */
  snapshot() {
    const now = this.now();
    return {
      providers: Object.fromEntries([...this.#providers].map(([id, e]) => [id, this.#view(e, now)])),
      models: Object.fromEntries([...this.#models].map(([ref, e]) => [ref, this.#view(e, now)]))
    };
  }

  /** Inputs for routing scores. `null` means "not enough data yet" - callers must stay neutral. */
  routingStats(providerId, modelRef) {
    const model = this.#model(modelRef);
    const w = this.#window(model);
    const enough = w.requests >= this.options.minSamples;
    return {
      samples: w.requests,
      successRate: enough ? w.successRate : null,
      latencyMs: model.ewmaLatencyMs,
      providerState: this.#provider(providerId).breaker.snapshot().state
    };
  }

  /** Non-consuming availability check for planning (does not take a probe permit). */
  peek(providerId, modelRef) {
    const now = this.now();
    const model = this.#model(modelRef);
    const pb = this.#provider(providerId).breaker.snapshot();
    const mb = model.breaker.snapshot();
    if (now < model.cooldownUntil) return { available: false, reason: "rate_limited", retryAt: model.cooldownUntil };
    if (pb.state === BreakerState.OPEN) return { available: false, reason: "provider_circuit_open", retryAt: pb.openUntil };
    if (mb.state === BreakerState.OPEN) return { available: false, reason: "model_circuit_open", retryAt: mb.openUntil };
    return { available: true, recovering: pb.state === BreakerState.HALF_OPEN || mb.state === BreakerState.HALF_OPEN };
  }
}
