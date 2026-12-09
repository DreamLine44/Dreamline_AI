// Normalized provider errors. Every adapter converts whatever went wrong (HTTP status,
// network failure, timeout, malformed response, blocked content) into one ProviderError so
// the router/orchestrator can make decisions without knowing provider-specific details.

export const ErrorKind = Object.freeze({
  AUTH: "auth",
  QUOTA: "quota",
  RATE_LIMIT: "rate_limit",
  TIMEOUT: "timeout",
  NETWORK: "network",
  CANCELLED: "cancelled",
  INVALID_REQUEST: "invalid_request",
  CONTEXT_LENGTH: "context_length",
  MODEL_NOT_FOUND: "model_not_found",
  CONTENT_FILTERED: "content_filtered",
  UNSUPPORTED: "unsupported",
  SERVER_ERROR: "server_error",
  INVALID_RESPONSE: "invalid_response",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown"
});

// retryable: the SAME request to the SAME provider may succeed if tried again later.
// fallbackEligible: a DIFFERENT suitable provider/model might succeed. The router must still
// verify capabilities before switching - this flag never means "any model will do".
const KIND_POLICY = Object.freeze({
  [ErrorKind.AUTH]: { retryable: false, fallbackEligible: true },
  [ErrorKind.QUOTA]: { retryable: false, fallbackEligible: true },
  [ErrorKind.RATE_LIMIT]: { retryable: true, fallbackEligible: true },
  [ErrorKind.TIMEOUT]: { retryable: true, fallbackEligible: true },
  [ErrorKind.NETWORK]: { retryable: true, fallbackEligible: true },
  [ErrorKind.CANCELLED]: { retryable: false, fallbackEligible: false },
  [ErrorKind.INVALID_REQUEST]: { retryable: false, fallbackEligible: false },
  [ErrorKind.CONTEXT_LENGTH]: { retryable: false, fallbackEligible: true },
  [ErrorKind.MODEL_NOT_FOUND]: { retryable: false, fallbackEligible: true },
  [ErrorKind.CONTENT_FILTERED]: { retryable: false, fallbackEligible: false },
  [ErrorKind.UNSUPPORTED]: { retryable: false, fallbackEligible: true },
  [ErrorKind.SERVER_ERROR]: { retryable: true, fallbackEligible: true },
  [ErrorKind.INVALID_RESPONSE]: { retryable: true, fallbackEligible: true },
  [ErrorKind.UNAVAILABLE]: { retryable: false, fallbackEligible: true },
  [ErrorKind.UNKNOWN]: { retryable: false, fallbackEligible: false }
});

export class ProviderError extends Error {
  constructor({ kind = ErrorKind.UNKNOWN, message, providerId, status, retryAfterMs, code, retryable, details, cause } = {}) {
    super(message || `Provider error (${kind})`);
    this.name = "ProviderError";
    this.kind = KIND_POLICY[kind] ? kind : ErrorKind.UNKNOWN;
    this.providerId = providerId;
    this.status = status;
    this.code = code;
    this.retryAfterMs = Number.isFinite(retryAfterMs) ? retryAfterMs : undefined;
    this.details = details;
    this.retryable = retryable ?? KIND_POLICY[this.kind].retryable;
    this.fallbackEligible = KIND_POLICY[this.kind].fallbackEligible;
    if (cause) Object.defineProperty(this, "cause", { value: cause, enumerable: false });
  }

  // Safe to log or return internally: no cause, no stack, no request payloads.
  toJSON() {
    return {
      kind: this.kind,
      message: this.message,
      providerId: this.providerId,
      status: this.status,
      code: this.code,
      retryable: this.retryable,
      fallbackEligible: this.fallbackEligible,
      retryAfterMs: this.retryAfterMs
    };
  }
}

const QUOTA_HINT = /quota|billing|credits?\b|insufficient (funds|balance)|payment required|exceeded your current|per[- ]day|daily/i;
const CONTEXT_HINT = /context[_ -]?(length|window)|too many tokens|maximum context|token limit|reduce the length|prompt is too long|input.*too long/i;
const MODEL_HINT = /model.*(not found|does not exist|not available|decommissioned|deprecated|no longer)|unknown model|invalid model|no such model/i;

const BAD_KEY_HINT = /api[_ ]?key (is )?(not valid|invalid|expired)|API_KEY_INVALID|invalid api key|incorrect api key/i;
const REGION_HINT = /location is not supported|not available in your (country|region)|unsupported (country|region)|not supported in your/i;

export function classifyHttpStatus(status, message = "") {
  // Some providers report a bad key as HTTP 400, or a regional restriction as 400/403. Both are
  // permanent for this provider but another provider can still serve the request.
  if (BAD_KEY_HINT.test(message)) return ErrorKind.AUTH;
  if (REGION_HINT.test(message)) return ErrorKind.UNAVAILABLE;
  if (status === 401 || status === 403) return ErrorKind.AUTH;
  if (status === 402) return ErrorKind.QUOTA;
  if (status === 408) return ErrorKind.TIMEOUT;
  if (status === 429) return QUOTA_HINT.test(message) ? ErrorKind.QUOTA : ErrorKind.RATE_LIMIT;
  if (status === 404) return MODEL_HINT.test(message) || /not found/i.test(message) ? ErrorKind.MODEL_NOT_FOUND : ErrorKind.INVALID_REQUEST;
  if (status === 413) return ErrorKind.CONTEXT_LENGTH;
  if (status === 400 || status === 422) {
    if (CONTEXT_HINT.test(message)) return ErrorKind.CONTEXT_LENGTH;
    if (MODEL_HINT.test(message)) return ErrorKind.MODEL_NOT_FOUND;
    return ErrorKind.INVALID_REQUEST;
  }
  if (status >= 500) return ErrorKind.SERVER_ERROR;
  if (status >= 400) return ErrorKind.INVALID_REQUEST;
  return ErrorKind.UNKNOWN;
}

export function invalidRequest(message, details) {
  return new ProviderError({ kind: ErrorKind.INVALID_REQUEST, message, details });
}

export function unsupported(providerId, message) {
  return new ProviderError({ kind: ErrorKind.UNSUPPORTED, providerId, message });
}
