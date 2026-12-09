// A circuit breaker for one dependency (a provider, or one model).
//   closed    - normal operation; consecutive failures are counted
//   open      - calls are refused until the cooldown ends
//   half_open - the cooldown ended; exactly ONE probe request is allowed through. If it
//               succeeds the breaker closes (recovery); if it fails the breaker re-opens with a
//               longer cooldown.
// The clock is injected so behaviour is deterministic in tests.

export const BreakerState = Object.freeze({ CLOSED: "closed", OPEN: "open", HALF_OPEN: "half_open" });

export class CircuitBreaker {
  #failureThreshold;
  #baseCooldownMs;
  #maxCooldownMs;
  #now;
  #consecutiveFailures = 0;
  #open = false;
  #openUntil = 0;
  #cooldownMs;
  #probeInFlight = false;
  #lastReason;
  #trips = 0;
  #lastRecoveredAt;
  #lastOpenedAt;

  constructor({ failureThreshold = 5, cooldownMs = 30_000, maxCooldownMs = 300_000, now = Date.now } = {}) {
    this.#failureThreshold = failureThreshold;
    this.#baseCooldownMs = cooldownMs;
    this.#maxCooldownMs = Math.max(cooldownMs, maxCooldownMs);
    this.#cooldownMs = cooldownMs;
    this.#now = now;
  }

  /** @returns {{allowed:boolean, probe:boolean, retryAt?:number}} */
  allow() {
    if (!this.#open) return { allowed: true, probe: false };
    const now = this.#now();
    if (now < this.#openUntil) return { allowed: false, probe: false, retryAt: this.#openUntil };
    if (this.#probeInFlight) return { allowed: false, probe: false, retryAt: now + 1000 };
    this.#probeInFlight = true;
    return { allowed: true, probe: true };
  }

  success() {
    if (this.#open) this.#lastRecoveredAt = this.#now();
    this.#open = false;
    this.#probeInFlight = false;
    this.#consecutiveFailures = 0;
    this.#cooldownMs = this.#baseCooldownMs;
    this.#lastReason = undefined;
  }

  failure(reason) {
    if (this.#open) {
      // The probe (or a straggler) failed: back off harder.
      this.#probeInFlight = false;
      this.#cooldownMs = Math.min(this.#maxCooldownMs, this.#cooldownMs * 2);
      this.#openFor(this.#cooldownMs, reason);
      return;
    }
    this.#consecutiveFailures += 1;
    if (this.#consecutiveFailures >= this.#failureThreshold) this.#openFor(this.#cooldownMs, reason);
  }

  /** Opens immediately (credentials rejected, quota exhausted, model gone...). */
  trip(cooldownMs, reason) {
    this.#probeInFlight = false;
    this.#openFor(cooldownMs, reason);
  }

  /** Gives back a probe permit when the request ended without a verdict (e.g. cancelled). */
  releaseProbe() {
    this.#probeInFlight = false;
  }

  #openFor(ms, reason) {
    this.#open = true;
    this.#openUntil = this.#now() + ms;
    this.#lastOpenedAt = this.#now();
    this.#lastReason = reason;
    this.#trips += 1;
  }

  snapshot() {
    const now = this.#now();
    let state = BreakerState.CLOSED;
    if (this.#open) state = now >= this.#openUntil ? BreakerState.HALF_OPEN : BreakerState.OPEN;
    return {
      state,
      consecutiveFailures: this.#consecutiveFailures,
      openUntil: this.#open ? this.#openUntil : undefined,
      lastReason: this.#lastReason,
      trips: this.#trips,
      lastOpenedAt: this.#lastOpenedAt,
      lastRecoveredAt: this.#lastRecoveredAt
    };
  }
}
