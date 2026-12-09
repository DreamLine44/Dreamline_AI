import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { makeModelDescriptor } from "../modelDescriptor.js";
import { OpenAICompatibleProvider } from "./OpenAICompatibleProvider.js";

// A configurable adapter for any server that implements the OpenAI chat-completions dialect:
// Ollama (http://localhost:11434/v1), LM Studio, vLLM, llama.cpp server, OpenAI itself, etc.
// Declared in the models config under "customProviders". Nothing is assumed about its models
// beyond "can chat and stream"; the operator declares anything more.
export class GenericOpenAIProvider extends OpenAICompatibleProvider {
  constructor({ id, displayName, baseUrl, apiKey, maxTokensParam = "max_tokens", imageInput = false, ...options } = {}) {
    super({ id, displayName: displayName || id, ...options });
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this._maxTokensParam = maxTokensParam;
    this._imageInput = imageInput;
  }

  get configured() {
    return Boolean(this.baseUrl);
  }
  get unconfiguredReason() {
    return "baseUrl is not set";
  }
  get secrets() {
    return this.apiKey ? [this.apiKey] : [];
  }
  get features() {
    return { ...super.features, imageInput: this._imageInput, structuredOutput: true };
  }
  get maxTokensParam() {
    return this._maxTokensParam;
  }
  chatUrl() {
    return `${this.baseUrl}/chat/completions`;
  }
  modelsUrl() {
    return `${this.baseUrl}/models`;
  }
  authHeaders() {
    return this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {};
  }
  mapModel(raw) {
    if (!raw || typeof raw.id !== "string") return null;
    return makeModelDescriptor({
      id: raw.id,
      kind: ModelKind.CHAT,
      contextWindow: raw.context_length ?? raw.context_window,
      capabilities: { [Capability.TEXT_GENERATION]: Confidence.ASSUMED, [Capability.STREAMING]: Confidence.ASSUMED }
    });
  }
}
