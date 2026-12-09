import { ErrorKind, ProviderError } from "../errors.js";

/**
 * Delay before retrying the same model, or null when waiting is not worthwhile.
 * Exponential growth with "equal jitter" (half fixed, half random) so many clients that failed
 * together do not retry together. A provider's Retry-After is honoured, but a wait longer than
 * maxRetryAfterMs returns null: better to fail over than to stall the user.
 */
export function computeRetryDelay({ attempt, baseMs = 500, maxMs = 8000, retryAfterMs, maxRetryAfterMs = 15_000, random = Math.random }) {
  const cap = Math.min(maxMs, baseMs * 2 ** attempt);
  const jittered = Math.round(cap / 2 + random() * (cap / 2));
  if (retryAfterMs === undefined) return jittered;
  if (retryAfterMs > maxRetryAfterMs) return null;
  return Math.max(retryAfterMs, jittered);
}

/** A sleep that ends early (with a "cancelled" ProviderError) when the caller aborts. */
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const cancelled = () => new ProviderError({ kind: ErrorKind.CANCELLED, message: "The request was cancelled." });
