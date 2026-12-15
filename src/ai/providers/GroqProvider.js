import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { makeModelDescriptor } from "../modelDescriptor.js";
import { OpenAICompatibleProvider } from "./OpenAICompatibleProvider.js";

export const GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";

// Groq's model list returns only: id, owned_by, active, context_window (and
// max_completion_tokens on single-model lookups). It does NOT say which models support tools,
// JSON schema, vision or reasoning, so those capabilities must come from the operator's models
// config. Everything this adapter infers from a model id is marked "assumed".
export class GroqProvider extends OpenAICompatibleProvider {
  constructor({ apiKey, baseUrl = GROQ_DEFAULT_BASE_URL, ...options } = {}) {
    super({ id: "groq", displayName: "Groq", ...options });
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  get configured() {
    return Boolean(this.apiKey);
  }
  get unconfiguredReason() {
    return "GROQ_API_KEY is not set";
  }
  get secrets() {
    return [this.apiKey];
  }
  freeEligibility() {
    return { eligible: true, reason: "groq_free_quota" };
  }
  get features() {
    // Groq documents image input (vision models), JSON mode and json_schema (supported models only).
    return { ...super.features, imageInput: true, structuredOutput: true };
  }
  // Groq documents max_tokens as deprecated in favour of max_completion_tokens.
  get maxTokensParam() {
    return "max_completion_tokens";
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

  mapModel(raw) {
    if (!raw || typeof raw.id !== "string") return null;
    const id = raw.id;
    let kind = ModelKind.CHAT;
    if (/whisper/i.test(id)) kind = ModelKind.TRANSCRIPTION;
    else if (/tts|orpheus/i.test(id)) kind = ModelKind.SPEECH;
    else if (/guard/i.test(id)) kind = ModelKind.MODERATION;

    const capabilities = {};
    if (kind === ModelKind.CHAT) {
      capabilities[Capability.TEXT_GENERATION] = Confidence.ASSUMED;
      capabilities[Capability.STREAMING] = Confidence.ASSUMED;
      // Groq's model list never reports vision support, so infer it from the
      // known vision families. Without this, image requests can never route
      // to Groq and depend entirely on other providers being healthy.
      if (/llama-4-(scout|maverick)|llama-3\.2-(11b|90b)-vision|qwen.*-vl|pixtral|llava|vision/i.test(id)) {
        capabilities[Capability.IMAGE_UNDERSTANDING] = Confidence.ASSUMED;
        capabilities[Capability.MULTIMODAL] = Confidence.ASSUMED;
      }
    } else if (kind === ModelKind.TRANSCRIPTION) capabilities[Capability.TRANSCRIPTION] = Confidence.ASSUMED;
    else if (kind === ModelKind.SPEECH) capabilities[Capability.SPEECH_GENERATION] = Confidence.ASSUMED;

    return makeModelDescriptor({
      id,
      kind,
      contextWindow: raw.context_window,
      maxOutputTokens: raw.max_completion_tokens,
      capabilities,
      available: raw.active !== false
    });
  }
}
