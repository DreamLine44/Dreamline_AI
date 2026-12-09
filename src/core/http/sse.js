export function clientAbortScope(req, res) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const onClose = () => {
    if (!res.writableEnded) abort();
  };
  if (req.aborted) abort();
  req.once("aborted", abort);
  res.once("close", onClose);
  return {
    signal: controller.signal,
    dispose() {
      req.removeListener("aborted", abort);
      res.removeListener("close", onClose);
    }
  };
}

export async function writeSse(res, event, signal) {
  if (signal.aborted || res.destroyed) return false;
  const name = /^[a-z_]+$/.test(event.type) ? event.type : "message";
  const canWrite = res.write(`event: ${name}\ndata: ${JSON.stringify(event)}\n\n`);
  res.flush?.();
  if (canWrite) return true;

  await new Promise((resolve) => {
    const cleanup = () => {
      res.removeListener("drain", onDrain);
      res.removeListener("close", onAbort);
      res.removeListener("error", onAbort);
      signal.removeEventListener("abort", onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); resolve(); };
    res.once("drain", onDrain);
    res.once("close", onAbort);
    res.once("error", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return !signal.aborted && !res.destroyed;
}
