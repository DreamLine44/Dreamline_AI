import { ErrorKind, ProviderError } from "../errors.js";
import { toProviderError } from "../http/client.js";
import { abortableSleep, computeRetryDelay } from "./backoff.js";

// Runs an operation against an ordered list of candidate models with retries and fail-over.
//
//   per model     : retry transient failures (rate limit, timeout, 5xx, network...) with exponential
//                   backoff + jitter, honouring Retry-After; give up on that model when the wait would
//                   be unreasonable or retries are used up
//   across models : move to the next candidate only when the failure says another model could succeed
//                   (error.fallbackEligible). A bad request, blocked content or a cancellation stops
//                   everything immediately - switching models would not help and could hide the problem
//   budgets       : a total deadline and a maximum number of attempts bound the whole call
//   honesty       : when everything fails, a RoutingFailure carries every attempt; nothing is retried
//                   forever and nothing is reported as success that was not
// Candidates are expected to be pre-filtered for capability compatibility by the router, so a
// fail-over never lands on a model that cannot do the job.

export const DEFAULT_EXECUTOR_CONFIG = Object.freeze({
  maxRetriesPerModel: 1,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 2000,
  maxRetryAfterMs: 3000,
  totalTimeoutMs: 120_000,
  maxAttempts: 100,
  attemptTimeoutMs: undefined // undefined: each adapter's own request timeout applies
});

export class RoutingFailure extends Error {
  /**
   * reason: terminal_error | candidates_exhausted | pinned_model_failed | deadline_exceeded |
   *         attempt_limit | cancelled | stream_interrupted
   */
  constructor({ reason, cause, attempts = [], partial = false }) {
    super(`AI routing failed (${reason}${cause?.kind ? `: ${cause.kind}` : ""})`);
    this.name = "RoutingFailure";
    this.reason = reason;
    this.attempts = attempts;
    this.partial = partial; // true when part of a streamed answer had already been delivered
    if (cause) Object.defineProperty(this, "cause", { value: cause, enumerable: false });
  }
  get kind() {
    return this.cause?.kind;
  }
}

const TERMINAL = new Set([ErrorKind.CANCELLED]);

export class FallbackExecutor {
  constructor({ health, config = {}, clock = {}, random = Math.random, logger = { info() {}, warn() {}, debug() {} } }) {
    this.health = health;
    this.config = { ...DEFAULT_EXECUTOR_CONFIG, ...config };
    // Wrap, don't copy: an injected clock may be an object whose methods rely on `this`.
    this.clock = { now: clock.now ? () => clock.now() : () => Date.now(), sleep: clock.sleep ? (ms, signal) => clock.sleep(ms, signal) : abortableSleep };
    this.random = random;
    this.logger = logger;
  }

  #state(candidates, { signal, fallback }) {
    const now = this.clock.now();
    return { remaining: [...candidates], first: candidates[0], attempts: [], count: 0, deadline: now + this.config.totalTimeoutMs, signal, fallback, lastError: undefined };
  }

  #budget(st) {
    if (st.signal?.aborted) throw new RoutingFailure({ reason: "cancelled", cause: new ProviderError({ kind: ErrorKind.CANCELLED, message: "The request was cancelled." }), attempts: st.attempts });
    if (st.count >= this.config.maxAttempts) throw new RoutingFailure({ reason: "attempt_limit", cause: st.lastError, attempts: st.attempts });
    if (this.clock.now() >= st.deadline) {
      throw new RoutingFailure({ reason: "deadline_exceeded", cause: st.lastError ?? new ProviderError({ kind: ErrorKind.TIMEOUT, message: "The overall time budget was used up." }), attempts: st.attempts });
    }
  }

  #timeout(st) {
    const left = st.deadline - this.clock.now();
    return this.config.attemptTimeoutMs ? Math.min(this.config.attemptTimeoutMs, left) : left;
  }

  #record(st, cand, outcome, extra = {}) {
    const entry = { providerId: cand.model.providerId, model: cand.model.id, ref: cand.model.ref, outcome, ...extra };
    st.attempts.push(entry);
    return entry;
  }

  /** What to do after a failed attempt: retry this model, move on, or stop. */
  #decide(err, cand, tryIndex, st, { canRetry = true, canMove = true } = {}) {
    st.lastError = err;
    if (TERMINAL.has(err.kind)) return { action: "stop", reason: "cancelled" };

    // A rate limit/quota response belongs to the current provider/model. Waiting here
    // stalls the user and duplicate retries do not improve availability; fail over now.
    if (err.kind === ErrorKind.RATE_LIMIT || err.kind === ErrorKind.QUOTA) {
      if (!canMove) return { action: "stop", reason: "terminal_error" };
      if (!st.fallback) return { action: "stop", reason: "pinned_model_failed" };
      if (!err.fallbackEligible) return { action: "stop", reason: "terminal_error" };
      return { action: "next" };
    }

    if (err.kind === ErrorKind.CONTEXT_LENGTH && cand.model.contextWindow) {
      st.remaining = st.remaining.filter((c) => !c.model.contextWindow || c.model.contextWindow > cand.model.contextWindow);
    }

    if (canRetry && err.retryable && tryIndex < this.config.maxRetriesPerModel) {
      const delayMs = computeRetryDelay({ attempt: tryIndex, baseMs: this.config.retryBaseDelayMs, maxMs: this.config.retryMaxDelayMs, retryAfterMs: err.retryAfterMs, maxRetryAfterMs: this.config.maxRetryAfterMs, random: this.random });
      if (delayMs !== null && this.clock.now() + delayMs < st.deadline) return { action: "retry", delayMs };
    }

    if (!canMove) return { action: "stop", reason: "terminal_error" };
    if (!st.fallback) return { action: "stop", reason: "pinned_model_failed" };
    if (!err.fallbackEligible) return { action: "stop", reason: "terminal_error" };
    return { action: "next" };
  }

  async #wait(ms, st) {
    try {
      await this.clock.sleep(ms, st.signal);
    } catch {
      throw new RoutingFailure({ reason: "cancelled", cause: new ProviderError({ kind: ErrorKind.CANCELLED, message: "The request was cancelled." }), attempts: st.attempts });
    }
  }

  /**
   * @param candidates  ordered router candidates ({ model, ... })
   * @param operation   async ({ candidate, timeoutMs, signal }) => result (throws ProviderError on failure)
   * @returns { result, candidate, attempts, fallbackUsed }
   */
  async run({ candidates, operation, signal, fallback = true }) {
    const st = this.#state(candidates, { signal, fallback });
    while (st.remaining.length) {
      const cand = st.remaining.shift();
      let tryIndex = 0;
      while (true) {
        this.#budget(st);
        const permit = this.health.beforeAttempt(cand.model.providerId, cand.model.ref);
        if (!permit.allowed) {
          this.#record(st, cand, "skipped", { reason: permit.reason });
          break;
        }
        st.count += 1;
        const started = this.clock.now();
        try {
          const result = await operation({ candidate: cand, timeoutMs: this.#timeout(st), signal });
          const durationMs = this.clock.now() - started;
          permit.success({ latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : durationMs });
          this.#record(st, cand, "success", { durationMs });
          return { result, candidate: cand, attempts: st.attempts, fallbackUsed: cand.model.ref !== st.first.model.ref };
        } catch (error) {
          const err = toProviderError(error, { providerId: cand.model.providerId });
          const durationMs = this.clock.now() - started;
          if (err.kind === ErrorKind.CANCELLED) permit.cancel();
          else permit.failure(err, { latencyMs: durationMs });
          this.#record(st, cand, "failed", { errorKind: err.kind, status: err.status, durationMs });
          const decision = this.#decide(err, cand, tryIndex, st);
          this.logger.debug("ai_attempt_failed", { ref: cand.model.ref, kind: err.kind, action: decision.action });
          if (decision.action === "retry") {
            tryIndex += 1;
            await this.#wait(decision.delayMs, st);
            continue;
          }
          if (decision.action === "stop") throw new RoutingFailure({ reason: decision.reason, cause: err, attempts: st.attempts });
          break; // next candidate
        }
      }
    }
    throw new RoutingFailure({ reason: "candidates_exhausted", cause: st.lastError, attempts: st.attempts });
  }

  /**
   * Streaming version. Retry and fail-over are only possible BEFORE the first piece of content has
   * been delivered. After that, switching providers would splice two different answers together
   * (or repeat text), so an error ends the stream as a RoutingFailure with partial = true.
   *
   * @param open  ({ candidate, timeoutMs, signal }) => async iterable of stream events
   * yields the adapter's events unchanged; the final "done" event gets { candidate, attempts, fallbackUsed }
   */
  async *runStream({ candidates, open, signal, fallback = true }) {
    const st = this.#state(candidates, { signal, fallback });
    while (st.remaining.length) {
      const cand = st.remaining.shift();
      let tryIndex = 0;
      while (true) {
        this.#budget(st);
        const permit = this.health.beforeAttempt(cand.model.providerId, cand.model.ref);
        if (!permit.allowed) {
          this.#record(st, cand, "skipped", { reason: permit.reason });
          break;
        }
        st.count += 1;
        const started = this.clock.now();
        let emitted = false;
        let finished = false;
        try {
          for await (const event of open({ candidate: cand, timeoutMs: this.#timeout(st), signal })) {
            if (event.type === "text" || event.type === "tool_call") emitted = true;
            if (event.type === "done") {
              const durationMs = this.clock.now() - started;
              permit.success({ latencyMs: Number.isFinite(event.response?.latencyMs) ? event.response.latencyMs : durationMs });
              this.#record(st, cand, "success", { durationMs });
              finished = true;
              yield { ...event, routing: { candidate: cand, attempts: st.attempts, fallbackUsed: cand.model.ref !== st.first.model.ref } };
              return;
            }
            yield event;
          }
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: cand.model.providerId, message: "The stream ended without a final event." });
        } catch (error) {
          if (finished) throw error;
          const err = toProviderError(error, { providerId: cand.model.providerId });
          const durationMs = this.clock.now() - started;
          if (err.kind === ErrorKind.CANCELLED) permit.cancel();
          else permit.failure(err, { latencyMs: durationMs });
          this.#record(st, cand, "failed", { errorKind: err.kind, status: err.status, durationMs, ...(emitted && { reason: "after_partial_output" }) });
          if (emitted) throw new RoutingFailure({ reason: err.kind === ErrorKind.CANCELLED ? "cancelled" : "stream_interrupted", cause: err, attempts: st.attempts, partial: true });
          const decision = this.#decide(err, cand, tryIndex, st);
          if (decision.action === "retry") {
            tryIndex += 1;
            await this.#wait(decision.delayMs, st);
            continue;
          }
          if (decision.action === "stop") throw new RoutingFailure({ reason: decision.reason, cause: err, attempts: st.attempts });
          break;
        } finally {
          // The consumer walked away (or an error escaped) without a verdict: free the permit.
          if (!finished) permit.cancel();
        }
      }
    }
    throw new RoutingFailure({ reason: "candidates_exhausted", cause: st.lastError, attempts: st.attempts });
  }
}
