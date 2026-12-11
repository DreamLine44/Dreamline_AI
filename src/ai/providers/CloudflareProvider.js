import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { makeModelDescriptor } from "../modelDescriptor.js";
import { OpenAICompatibleProvider } from "./OpenAICompatibleProvider.js";

export const CLOUDFLARE_DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
const MODEL_PAGE_SIZE = 50;
const MAX_MODEL_PAGES = 20;

export function normalizeCloudflareBaseUrl(raw) {
  return raw.replace(/\/+$/, "").replace(/\/accounts\/[^/]+\/ai\/v1$/i, "");
}

// Cloudflare's model-search endpoint documents its result items as an untyped object, so model
// metadata parsing here is deliberately tolerant: we read what is present and never invent the
// rest. Capabilities Cloudflare does not state stay unset (the operator can declare them in the
// models config).
export class CloudflareProvider extends OpenAICompatibleProvider {
  constructor({ accountId, apiToken, baseUrl = CLOUDFLARE_DEFAULT_BASE_URL, gatewayId, freeCatalog, ...options } = {}) {
    super({ id: "cloudflare", displayName: "Cloudflare Workers AI", ...options });
    this.accountId = accountId;
    this.apiToken = apiToken;
    this.baseUrl = normalizeCloudflareBaseUrl(baseUrl);
    this.gatewayId = gatewayId;
    this.freeCatalog = freeCatalog;
  }

  get configured() {
    return Boolean(this.accountId && this.apiToken);
  }
  get unconfiguredReason() {
    return !this.accountId ? "CLOUDFLARE_ACCOUNT_ID is not set" : "CLOUDFLARE_API_TOKEN is not set";
  }
  get secrets() {
    return [this.apiToken];
  }
  freeEligibility(model) {
    if (!this.freeCatalog?.isFree(this.id, model?.id)) {
      return { eligible: false, reason: "official_free_catalog_not_verified" };
    }
    return { eligible: true, reason: "official_free_catalog" };
  }
  get features() {
    return { ...super.features, imageInput: false, structuredOutput: false };
  }
  chatUrl() {
    return `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/v1/chat/completions`;
  }
  modelsUrl() {
    return `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/models/search?per_page=${MODEL_PAGE_SIZE}&page=1`;
  }
  authHeaders() {
    const headers = { authorization: `Bearer ${this.apiToken}` };
    // Only needed when routing through AI Gateway; Cloudflare documents it as an opt-in header.
    if (this.gatewayId) headers["cf-aig-gateway-id"] = this.gatewayId;
    return headers;
  }
  buildBody(request, options) {
    const messages = [];
    const systemParts = [];
    for (const message of request.messages) {
      if (message.role === "system") {
        const content = typeof message.content === "string"
          ? message.content
          : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        if (content.trim()) systemParts.push(content.trim());
      } else {
        messages.push(message);
      }
    }
    if (systemParts.length) {
      messages.unshift({ role: "system", content: systemParts.join("\n\n") });
    }
    return super.buildBody({ ...request, messages }, options);
  }
  extractErrorMessage(parsed) {
    const first = parsed?.errors?.[0];
    if (first) return { message: first.message, code: first.code };
    return super.extractErrorMessage(parsed);
  }

  // Cloudflare list responses are { success, errors, result: [...], result_info? }. Pages are
  // fetched until one comes back short or empty (bounded so a bad response cannot loop forever).
  parseModelsPage(json, currentUrl) {
    const models = Array.isArray(json?.result) ? json.result : [];
    let next;
    if (models.length >= MODEL_PAGE_SIZE) {
      const url = new URL(currentUrl);
      const page = Number(url.searchParams.get("page") || "1");
      if (page < MAX_MODEL_PAGES) {
        url.searchParams.set("page", String(page + 1));
        next = url.href;
      }
    }
    return { models, next };
  }

  mapModel(raw) {
    const id = raw?.name ?? raw?.id;
    if (typeof id !== "string" || !id) return null;
    const task = String(raw?.task?.name ?? raw?.task ?? "");
    let kind = ModelKind.OTHER;
    if (/text generation/i.test(task)) kind = ModelKind.CHAT;
    else if (/embedding/i.test(task)) kind = ModelKind.EMBEDDING;
    else if (/speech recognition/i.test(task)) kind = ModelKind.TRANSCRIPTION;
    else if (/text[- ]to[- ]speech/i.test(task)) kind = ModelKind.SPEECH;
    else if (/text[- ]to[- ]image/i.test(task)) kind = ModelKind.IMAGE_GENERATION;

    const props = new Map();
    for (const p of Array.isArray(raw?.properties) ? raw.properties : []) {
      if (p && typeof p.property_id === "string") props.set(p.property_id, p.value);
    }
    const truthy = (v) => v === true || v === "true";

    const capabilities = {};
    if (kind === ModelKind.CHAT) {
      capabilities[Capability.TEXT_GENERATION] = Confidence.DECLARED; // from the task name
      capabilities[Capability.STREAMING] = Confidence.ASSUMED;
      if (truthy(props.get("function_calling"))) capabilities[Capability.TOOL_CALLING] = Confidence.DECLARED;
      if (truthy(props.get("reasoning"))) capabilities[Capability.REASONING] = Confidence.DECLARED;
    } else if (kind === ModelKind.EMBEDDING) capabilities[Capability.EMBEDDINGS] = Confidence.DECLARED;
    else if (kind === ModelKind.TRANSCRIPTION) capabilities[Capability.TRANSCRIPTION] = Confidence.DECLARED;
    else if (kind === ModelKind.SPEECH) capabilities[Capability.SPEECH_GENERATION] = Confidence.DECLARED;

    const deprecation = raw?.planned_deprecation_date ? Date.parse(raw.planned_deprecation_date) : NaN;
    return makeModelDescriptor({
      id,
      kind,
      contextWindow: Number(props.get("context_window") ?? props.get("max_total_tokens")) || undefined,
      capabilities,
      available: !(Number.isFinite(deprecation) && deprecation < Date.now()),
      deprecatesAt: Number.isFinite(deprecation) ? new Date(deprecation).toISOString() : undefined
    });
  }
}
