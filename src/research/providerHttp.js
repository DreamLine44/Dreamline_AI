import { AppError } from "../core/errors/AppError.js";

const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

export async function fetchProviderJson({
  url,
  options,
  fetchImpl = globalThis.fetch,
  timeoutMs = 12_000,
  signal,
  providerName,
  mapHttpError
}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromCaller = () => controller.abort(signal.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", abortFromCaller, { once: true });

  try {
    const response = await fetchImpl(url, { ...options, redirect: "error", signal: controller.signal });
    if (!response.ok) throw mapHttpError(response.status);
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > RESPONSE_MAX_BYTES) {
      throw new AppError(`${providerName} returned an oversized response.`, 502, "WEB_SEARCH_INVALID_RESPONSE");
    }

    let text;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > RESPONSE_MAX_BYTES) {
            await reader.cancel();
            throw new AppError(`${providerName} returned an oversized response.`, 502, "WEB_SEARCH_INVALID_RESPONSE");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(bytes);
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, "utf8") > RESPONSE_MAX_BYTES) {
        throw new AppError(`${providerName} returned an oversized response.`, 502, "WEB_SEARCH_INVALID_RESPONSE");
      }
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new AppError(`${providerName} returned an invalid response.`, 502, "WEB_SEARCH_INVALID_RESPONSE");
    }
  } catch (error) {
    if (error?.isOperational) throw error;
    if (signal?.aborted) throw new AppError(`${providerName} request was cancelled.`, 499, "REQUEST_CANCELLED");
    if (controller.signal.aborted) throw new AppError(`${providerName} request timed out. Please try again.`, 504, "WEB_SEARCH_TIMEOUT");
    throw new AppError(`${providerName} could not be reached. Please try again.`, 502, "WEB_SEARCH_FAILED");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortFromCaller);
  }
}
