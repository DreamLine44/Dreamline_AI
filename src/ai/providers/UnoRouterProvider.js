import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { makeModelDescriptor } from "../modelDescriptor.js";
import { ErrorKind, ProviderError } from "../errors.js";
import { readJson, sendRequest } from "../http/client.js";
import { IMAGE_GENERATION_LIMITS } from "../request.js";
import { OpenAICompatibleProvider } from "./OpenAICompatibleProvider.js";

export const UNOROUTER_DEFAULT_BASE_URL = "https://api.unorouter.com/v1";
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_MIME_TYPES = Object.freeze({ png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", webp: "image/webp" });
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectImageMimeType(bytes) {
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

function declaredImageMimeType(image) {
  const declared = [image.mime_type, image.format].filter((value) => value !== undefined && value !== null);
  if (!declared.length) return undefined;
  return declared.map((value) => {
    const format = String(value).toLowerCase().replace(/^image\//, "");
    return Object.hasOwn(IMAGE_MIME_TYPES, format) ? IMAGE_MIME_TYPES[format] : null;
  });
}

export class UnoRouterProvider extends OpenAICompatibleProvider {
  constructor({ apiKey, baseUrl = UNOROUTER_DEFAULT_BASE_URL, logger = { warn() {} }, ...options } = {}) {
    super({ id: "unorouter", displayName: "UnoRouter", ...options });
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.logger = logger;
    this.catalog = new Map();
  }

  get configured() {
    return Boolean(this.apiKey);
  }
  get unconfiguredReason() {
    return "UNOROUTER_API_KEY is not set";
  }
  get secrets() {
    return [this.apiKey];
  }
  freeEligibility(model) {
    if (!model?.id?.endsWith(":free")) return { eligible: false, reason: "model_id_not_free" };
    const pricing = model.pricing;
    if (
      !pricing ||
      !Number.isFinite(pricing.inputPerMillionTokens) ||
      !Number.isFinite(pricing.outputPerMillionTokens) ||
      pricing.inputPerMillionTokens !== 0 ||
      pricing.outputPerMillionTokens !== 0
    ) {
      return { eligible: false, reason: "pricing_not_verified_zero" };
    }
    if (pricing.freeEligible !== true) return { eligible: false, reason: "catalog_free_flag_missing" };
    return { eligible: true, reason: "verified_zero_pricing" };
  }
  get features() {
    return { ...super.features, imageInput: true, imageGeneration: true, structuredOutput: true };
  }
  chatUrl() {
    return `${this.baseUrl}/chat/completions`;
  }
  modelsUrl() {
    return `${this.baseUrl}/models`;
  }
  authHeaders() {
    return { authorization: `Bearer ${this.apiKey}` };
  }

  async _generateImage(request, { signal, timeoutMs }) {
    const { response, scope } = await sendRequest({
      fetchImpl: this.fetchImpl,
      url: `${this.baseUrl}/images/generations`,
      headers: { "content-type": "application/json", accept: "application/json", ...this.authHeaders() },
      body: { model: request.model, prompt: request.prompt, n: 1, size: request.size },
      timeoutMs,
      signal,
      providerId: this.id,
      secrets: this.secrets,
      extractMessage: (json) => this.extractErrorMessage(json)
    });
    try {
      const json = await readJson(response, { scope, providerId: this.id, secrets: this.secrets });
      if (json?.error) {
        const error = this.extractErrorMessage(json) ?? {};
        throw new ProviderError({
          kind: ErrorKind.SERVER_ERROR,
          providerId: this.id,
          message: `${this.displayName} reported an error: ${error.message ?? "unknown error"}`
        });
      }
      const image = Array.isArray(json?.data) ? json.data[0] : null;
      if (typeof image?.b64_json === "string" && BASE64.test(image.b64_json)) {
        const bytes = Buffer.from(image.b64_json, "base64");
        const detectedMimeType = detectImageMimeType(bytes);
        const declaredMimeTypes = declaredImageMimeType(image);
        if (
          !bytes.length ||
          bytes.length > IMAGE_GENERATION_LIMITS.outputBytes ||
          bytes.toString("base64").replace(/=+$/, "") !== image.b64_json.replace(/=+$/, "") ||
          !detectedMimeType ||
          (declaredMimeTypes && declaredMimeTypes.some((mimeType) => mimeType !== detectedMimeType))
        ) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter returned an invalid or oversized generated image." });
        }
        return { image: { data: image.b64_json, mimeType: detectedMimeType } };
      }
      if (typeof image?.url === "string") {
        let url;
        try {
          url = new URL(image.url);
        } catch {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter returned an invalid generated-image URL." });
        }
        if (url.protocol !== "https:" || url.username || url.password) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter returned an unsafe generated-image URL." });
        }
        const mimeTypes = declaredImageMimeType(image);
        if (mimeTypes?.some((mimeType) => !mimeType) || (mimeTypes?.length && mimeTypes.some((mimeType) => mimeType !== mimeTypes[0]))) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter returned an unsupported generated-image format." });
        }
        return { image: { url: url.href, ...(mimeTypes?.[0] ? { mimeType: mimeTypes[0] } : {}) } };
      }
      throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter returned no generated image." });
    } finally {
      scope.dispose();
    }
  }

  async _listModels(context) {
    this.catalog.clear();
    try {
      const { response, scope } = await sendRequest({
        fetchImpl: this.fetchImpl,
        url: new URL("/api/pricing/catalog", this.baseUrl).href,
        method: "GET",
        headers: { accept: "application/json" },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        providerId: this.id,
        secrets: []
      });
      try {
        const json = await readJson(response, { scope, providerId: this.id });
        if (!Array.isArray(json?.models)) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: "UnoRouter's public model catalog had an unexpected format." });
        }
        this.catalog = new Map(json.models
          .filter((model) => typeof model?.model_name === "string")
          .map((model) => [model.model_name, model]));
      } finally {
        scope.dispose();
      }
    } catch (error) {
      this.logger.warn("ai_provider_catalog_unavailable", { providerId: this.id, errorKind: error?.kind ?? ErrorKind.UNKNOWN });
    }
    return super._listModels(context);
  }

  mapModel(raw) {
    if (!raw || typeof raw.id !== "string" || !raw.id.trim() || raw.id !== raw.id.trim() || raw.id.startsWith(":")) return null;

    const catalogModel = this.catalog.get(raw.id) ?? {};
    const model = {
      ...catalogModel,
      ...raw,
      tags: raw.tags ?? catalogModel.tags,
      type: raw.type ?? catalogModel.type,
      chat: raw.chat ?? catalogModel.chat
    };
    const endpoints = new Set(model.supported_endpoint_types ?? []);
    const tags = new Set(Array.isArray(model.tags)
      ? model.tags.map((tag) => String(tag).toLowerCase())
      : typeof model.tags === "string"
        ? model.tags.split(",").map((tag) => tag.trim().toLowerCase())
        : []);
    const isImageGeneration = endpoints.has("image-generation") || model.type === "image";
    const isEmbedding = endpoints.has("embedding") || model.type === "embedding" || /embed/i.test(raw.id);
    const isChat = !isImageGeneration && model.chat !== false && (endpoints.size === 0 || endpoints.has("openai"));
    const kind = isImageGeneration
      ? ModelKind.IMAGE_GENERATION
      : isEmbedding
        ? ModelKind.EMBEDDING
        : isChat
          ? ModelKind.CHAT
          : ModelKind.OTHER;
    const capabilities = {};

    if (kind === ModelKind.CHAT) {
      capabilities[Capability.TEXT_GENERATION] = Confidence.DECLARED;
      capabilities[Capability.STREAMING] = Confidence.DECLARED;
      const inputs = new Set([
        ...(model.architecture?.input_modalities ?? []),
        ...(model.input_modalities ?? []),
        ...(model.modalities ?? [])
      ]);
      if (inputs.has("image") || tags.has("vision")) capabilities[Capability.IMAGE_UNDERSTANDING] = Confidence.DECLARED;
      if (inputs.has("file") || tags.has("files")) capabilities[Capability.DOCUMENT_ANALYSIS] = Confidence.DECLARED;
      if (inputs.has("audio") || tags.has("audio")) capabilities[Capability.AUDIO_UNDERSTANDING] = Confidence.DECLARED;
      if ([...inputs].some((modality) => modality !== "text") || [...tags].some((tag) => ["vision", "files", "audio", "video"].includes(tag))) {
        capabilities[Capability.MULTIMODAL] = Confidence.DECLARED;
      }
    } else if (kind === ModelKind.EMBEDDING) {
      capabilities[Capability.EMBEDDINGS] = Confidence.DECLARED;
    } else if (kind === ModelKind.IMAGE_GENERATION) {
      capabilities[Capability.IMAGE_GENERATION] = Confidence.DECLARED;
    }

    const inputPrice = typeof model.input_price === "number" && Number.isFinite(model.input_price) ? model.input_price : undefined;
    const outputPrice = typeof model.output_price === "number" && Number.isFinite(model.output_price) ? model.output_price : undefined;
    const pricing = Number.isFinite(inputPrice) && Number.isFinite(outputPrice)
      ? {
          currency: "USD",
          inputPerMillionTokens: inputPrice,
          outputPerMillionTokens: outputPrice,
          source: "provider",
          freeEligible: model.is_free === true
        }
      : undefined;

    return makeModelDescriptor({
      id: raw.id,
      displayName: model.name ?? model.model_name,
      kind,
      contextWindow: model.context_length,
      maxOutputTokens: model.max_output_tokens,
      capabilities,
      pricing
    });
  }
}
