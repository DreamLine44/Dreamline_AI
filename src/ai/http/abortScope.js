// One timeout + one caller-supplied cancellation signal, merged into a single AbortSignal.
// Works on Node 20.0+ (AbortSignal.any needs 20.3). The scope remembers WHY it aborted so
// the caller can tell a timeout from a user cancellation.

export function createAbortScope({ timeoutMs, signal } = {}) {
  const controller = new AbortController();
  let reason = null;
  let timer = null;

  const abort = (why) => {
    if (reason) return;
    reason = why;
    controller.abort();
  };
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const arm = (ms) => {
    clear();
    if (ms > 0) {
      timer = setTimeout(() => abort("timeout"), ms);
      timer.unref?.();
    }
  };
  const onCallerAbort = () => abort("cancelled");

  if (signal) {
    if (signal.aborted) abort("cancelled");
    else signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  arm(timeoutMs);

  return {
    signal: controller.signal,
    arm, // (re)start the deadline, e.g. as an idle timer between stream chunks
    clear,
    cancel: () => abort("cancelled"),
    get reason() {
      return reason;
    },
    dispose() {
      clear();
      signal?.removeEventListener("abort", onCallerAbort);
    }
  };
}
