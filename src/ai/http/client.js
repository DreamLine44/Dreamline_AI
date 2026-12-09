import { ErrorKind, ProviderError, classifyHttpStatus } from "../errors.js";
import { redactSecrets } from "../redact.js";
import { createAbortScope } from "./abortScope.js";

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

async function readResponseBytes(response, maxBytes, { truncate = false } = {}) {
  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks = [];
    let totalBytes = 0;
    let overflow = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - totalBytes;
        if (value.byteLength > remaining) {
          overflow = true;
          if (truncate && remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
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
    return { bytes, overflow };
  }

  if (typeof response.arrayBuffer === "function") {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes: bytes.subarray(0, maxBytes), overflow: bytes.byteLength > maxBytes };
  }
  return null;
}

// Converts any thrown value into a ProviderError, using the scope to tell timeout from cancel.
export function toProviderError(error, { scope, providerId, secrets = [] } = {}) {
  if (error instanceof ProviderError) return error;
  if (scope?.reason === "timeout") {
    return new ProviderError({ kind: ErrorKind.TIMEOUT, providerId, message: "The provider did not respond in time.", cause: error });
  }
  if (scope?.reason === "cancelled" || error?.name === "AbortError") {
    return new ProviderError({ kind: ErrorKind.CANCELLED, providerId, message: "The request was cancelled.", cause: error });
  }
  const code = error?.cause?.code || error?.code;
  const message = redactSecrets(String(error?.cause?.message || error?.message || "Network error"), secrets);
  return new ProviderError({ kind: ErrorKind.NETWORK, providerId, code, message: `Could not reach the provider: ${message}`, cause: error });
}

export function parseRetryAfter(header, now = Date.now()) {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function readLimitedText(response) {
  try {
    const result = await readResponseBytes(response, MAX_ERROR_BODY_BYTES, { truncate: true });
    if (result) return new TextDecoder("utf-8", { fatal: false }).decode(result.bytes);
    const text = await response.text();
    return text.length > MAX_ERROR_BODY_BYTES ? text.slice(0, MAX_ERROR_BODY_BYTES) : text;
  } catch {
    return "";
  }
}

// `extractMessage(parsedJson, rawText)` lets each provider pull its own error format apart.
export async function throwForStatus(response, { providerId, secrets, extractMessage }) {
  const raw = await readLimitedText(response);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const extracted = extractMessage?.(parsed, raw) || {};
  const message = redactSecrets(extracted.message || raw.slice(0, 300) || response.statusText || `HTTP ${response.status}`, secrets);
  const kind = classifyHttpStatus(response.status, message);
  throw new ProviderError({
    kind,
    providerId,
    status: response.status,
    code: extracted.code === undefined ? undefined : String(extracted.code),
    message: `${providerId || "Provider"} returned ${response.status}: ${message}`,
    retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after"))
  });
}

/**
 * Sends one HTTP request. Returns { response, scope }. The caller MUST call scope.dispose() when
 * finished with the body. On failure the scope is disposed here and a ProviderError is thrown.
 * No retries happen at this layer: a single attempt, reported honestly.
 */
export async function sendRequest({ fetchImpl, url, method = "POST", headers, body, timeoutMs, signal, providerId, secrets, extractMessage }) {
  const scope = createAbortScope({ timeoutMs, signal });
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: scope.signal,
      redirect: "error" // an API host that redirects is misbehaving; never forward credentials elsewhere
    });
    if (!response.ok) await throwForStatus(response, { providerId, secrets, extractMessage });
    return { response, scope };
  } catch (error) {
    const normalized = toProviderError(error, { scope, providerId, secrets });
    scope.dispose();
    throw normalized;
  }
}

export async function readJson(response, { scope, providerId, secrets } = {}) {
  try {
    const result = await readResponseBytes(response, MAX_RESPONSE_BODY_BYTES);
    if (result) {
      if (result.overflow) {
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId, message: "The provider returned a response that exceeded the maximum size." });
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(result.bytes);
      try {
        return JSON.parse(text);
      } catch (error) {
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId, message: "The provider returned a response that was not valid JSON.", cause: error });
      }
    }
    return await response.json();
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (scope?.reason) throw toProviderError(error, { scope, providerId, secrets });
    throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId, message: "The provider returned a response that was not valid JSON.", cause: error });
  }
}
