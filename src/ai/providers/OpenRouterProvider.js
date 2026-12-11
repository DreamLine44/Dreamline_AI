import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { makeModelDescriptor, perMillionTokens } from "../modelDescriptor.js";
import { OpenAICompatibleProvider } from "./OpenAICompatibleProvider.js";

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

// OpenRouter has the richest model metadata of the four providers: modalities, supported
// parameters, context length and pricing are all declared per model. We deliberately do NOT use
// OpenRouter's own `models`/`route: fallback` routing; fallback is the router's job so that it
// stays provider-independent, observable and capability-checked.
export class OpenRouterProvider extends OpenAICompatibleProvider {
  constructor({ apiKey, baseUrl = OPENROUTER_DEFAULT_BASE_URL, appUrl, appName, ...options } = {}) {
    super({ id: "openrouter", displayName: "OpenRouter", ...options });
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.appUrl = appUrl;
    this.appName = appName;
  }

  get configured() {
    return Boolean(this.apiKey);
  }
  get unconfiguredReason() {
    return "OPENROUTER_API_KEY is not set";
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
    return { eligible: true, reason: "verified_zero_pricing" };
  }
  get features() {
    return { ...super.features, imageInput: true, structuredOutput: true };
  }
  chatUrl() {
    return `${this.baseUrl}/chat/completions`;
  }
  modelsUrl() {
    return `${this.baseUrl}/models`;
  }
  authHeaders() {
    const headers = { authorization: `Bearer ${this.apiKey}` };
    if (this.appUrl) headers["http-referer"] = this.appUrl;
    if (this.appName) headers["x-openrouter-title"] = this.appName;
    return headers;
  }

  mapModel(raw) {
    if (!raw || typeof raw.id !== "string") return null;
    const inputs = new Set(raw.architecture?.input_modalities ?? []);
    const outputs = new Set(raw.architecture?.output_modalities ?? ["text"]);
    const params = new Set(raw.supported_parameters ?? []);
    const D = Confidence.DECLARED;

    const capabilities = {};
    const isChat = outputs.has("text") && !outputs.has("embeddings");
    if (isChat) {
      capabilities[Capability.TEXT_GENERATION] = D;
      capabilities[Capability.STREAMING] = D; // OpenRouter documents SSE streaming for all models
      if (params.has("tools")) capabilities[Capability.TOOL_CALLING] = D;
      if (params.has("structured_outputs")) capabilities[Capability.STRUCTURED_OUTPUT] = D;
      if (params.has("response_format") || params.has("structured_outputs")) capabilities[Capability.JSON_MODE] = D;
      if (params.has("reasoning") || params.has("include_reasoning")) capabilities[Capability.REASONING] = D;
      if (inputs.has("image")) capabilities[Capability.IMAGE_UNDERSTANDING] = D;
      if (inputs.has("audio")) capabilities[Capability.AUDIO_UNDERSTANDING] = D;
      if (inputs.has("file")) capabilities[Capability.DOCUMENT_ANALYSIS] = D;
      if ([...inputs].filter((m) => m !== "text").length > 0) capabilities[Capability.MULTIMODAL] = D;
    }

    const prompt = perMillionTokens(raw.pricing?.prompt);
    const completion = perMillionTokens(raw.pricing?.completion);
    return makeModelDescriptor({
      id: raw.id,
      displayName: raw.name,
      kind: isChat ? ModelKind.CHAT : ModelKind.OTHER,
      contextWindow: raw.context_length ?? raw.top_provider?.context_length,
      maxOutputTokens: raw.top_provider?.max_completion_tokens,
      capabilities,
      pricing: prompt !== undefined || completion !== undefined ? { currency: "USD", inputPerMillionTokens: prompt, outputPerMillionTokens: completion, source: "provider" } : undefined
    });
  }
}
