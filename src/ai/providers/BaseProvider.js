import { ErrorKind, ProviderError, unsupported } from "../errors.js";
import { toProviderError } from "../http/client.js";
import { normalizeGenerateRequest, requestUsesImages } from "../request.js";

// Common behaviour for every provider adapter. Subclasses implement:
//   get configured / get unconfiguredReason / get secrets
//   _listModels(ctx)  -> ModelDescriptor[]
//   _generate(request, ctx) -> Response
//   async *_stream(request, ctx) -> stream events
// Adapters make exactly ONE attempt per call. Retrying, backoff, circuit breaking and fallback
// are the router's job; adapters only report accurately (error.retryable, error.retryAfterMs).

export class BaseProvider {
  constructor({ id, displayName, fetchImpl = globalThis.fetch, requestTimeoutMs = 60_000, streamIdleTimeoutMs = 30_000, discoveryTimeoutMs = 15_000 } = {}) {
    if (!id) throw new Error("A provider needs an id.");
    if (typeof fetchImpl !== "function") throw new Error("A fetch implementation is required.");
    this.id = id;
    this.displayName = displayName || id;
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.streamIdleTimeoutMs = streamIdleTimeoutMs;
    this.discoveryTimeoutMs = discoveryTimeoutMs;
  }

  // Which request features this adapter can express at all. Per-MODEL support is a separate
  // question answered by the model registry.
  get features() {
    return { streaming: true, toolCalling: true, imageInput: false, imageGeneration: false, jsonMode: true, structuredOutput: false, modelDiscovery: true };
  }
  get configured() {
    return false;
  }
  get unconfiguredReason() {
    return "not configured";
  }
  get secrets() {
    return [];
  }

  freeEligibility() {
    return { eligible: false, reason: "provider_free_eligibility_missing" };
  }

  describe() {
    return {
      id: this.id,
      displayName: this.displayName,
      configured: this.configured,
      unconfiguredReason: this.configured ? undefined : this.unconfiguredReason,
      features: this.features
    };
  }

  assertConfigured() {
    if (!this.configured) {
      throw new ProviderError({ kind: ErrorKind.UNAVAILABLE, providerId: this.id, message: `${this.displayName} is not configured (${this.unconfiguredReason}).` });
    }
  }

  #prepare(request) {
    this.assertConfigured();
    let normalized;
    try {
      normalized = normalizeGenerateRequest(request);
    } catch (error) {
      if (error instanceof ProviderError) error.providerId ??= this.id;
      throw error;
    }
    const f = this.features;
    if (normalized.tools?.length && !f.toolCalling) throw unsupported(this.id, `${this.displayName} does not support tool calling through this adapter.`);
    if (requestUsesImages(normalized) && !f.imageInput) throw unsupported(this.id, `${this.displayName} does not accept image input through this adapter.`);
    if (normalized.responseFormat?.type === "json_object" && !f.jsonMode) throw unsupported(this.id, `${this.displayName} does not support JSON mode through this adapter.`);
    if (normalized.responseFormat?.type === "json_schema" && !f.structuredOutput) throw unsupported(this.id, `${this.displayName} does not support schema-constrained output through this adapter.`);
    return normalized;
  }

  async generate(request, { signal, timeoutMs } = {}) {
    const normalized = this.#prepare(request);
    const started = Date.now();
    try {
      const response = await this._generate(normalized, { signal, timeoutMs: timeoutMs ?? this.requestTimeoutMs });
      return { ...response, providerId: this.id, model: normalized.model, latencyMs: Date.now() - started };
    } catch (error) {
      throw this.#stamp(error);
    }
  }

  async generateImage(request, { signal, timeoutMs } = {}) {
    this.assertConfigured();
    if (!this.features.imageGeneration) throw unsupported(this.id, `${this.displayName} does not support image generation.`);
    const started = Date.now();
    try {
      const response = await this._generateImage(request, { signal, timeoutMs: timeoutMs ?? this.requestTimeoutMs });
      return { ...response, providerId: this.id, model: request.model, latencyMs: Date.now() - started };
    } catch (error) {
      throw this.#stamp(error);
    }
  }

  async *stream(request, { signal, timeoutMs, idleTimeoutMs } = {}) {
    const normalized = this.#prepare(request);
    if (!this.features.streaming) throw unsupported(this.id, `${this.displayName} does not support streaming.`);
    const started = Date.now();
    try {
      for await (const event of this._stream(normalized, {
        signal,
        timeoutMs: timeoutMs ?? this.requestTimeoutMs,
        idleTimeoutMs: idleTimeoutMs ?? this.streamIdleTimeoutMs
      })) {
        if (event.type === "done") {
          yield { type: "done", response: { ...event.response, providerId: this.id, model: normalized.model, latencyMs: Date.now() - started } };
        } else {
          yield event;
        }
      }
    } catch (error) {
      throw this.#stamp(error);
    }
  }

  async listModels({ signal, timeoutMs } = {}) {
    this.assertConfigured();
    if (!this.features.modelDiscovery) return [];
    try {
      return await this._listModels({ signal, timeoutMs: timeoutMs ?? this.discoveryTimeoutMs });
    } catch (error) {
      throw this.#stamp(error);
    }
  }

  // Cheap reachability + credential check (one model-list call). Never throws.
  async ping({ signal, timeoutMs } = {}) {
    const started = Date.now();
    if (!this.configured) return { ok: false, latencyMs: 0, errorKind: ErrorKind.UNAVAILABLE };
    try {
      await this.listModels({ signal, timeoutMs });
      return { ok: true, latencyMs: Date.now() - started };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, errorKind: error.kind ?? ErrorKind.UNKNOWN };
    }
  }

  #stamp(error) {
    const normalized = toProviderError(error, { providerId: this.id, secrets: this.secrets });
    normalized.providerId ??= this.id;
    return normalized;
  }

  /* c8 ignore start */
  async _listModels() {
    throw new Error("_listModels not implemented");
  }
  async _generate() {
    throw new Error("_generate not implemented");
  }
  async _generateImage() {
    throw new Error("_generateImage not implemented");
  }
  async *_stream() {
    throw new Error("_stream not implemented");
  }
  /* c8 ignore stop */
}
