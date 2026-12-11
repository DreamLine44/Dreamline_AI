import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { ErrorKind, ProviderError, invalidRequest, unsupported } from "../errors.js";
import { readJson, sendRequest, toProviderError } from "../http/client.js";
import { parseSse } from "../http/sse.js";
import { makeModelDescriptor } from "../modelDescriptor.js";
import { textOf } from "../request.js";
import { FinishReason, providerUsage, unavailableUsage } from "../response.js";
import { BaseProvider } from "./BaseProvider.js";

export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const API_VERSION = "v1beta";

export function normalizeGeminiBaseUrl(raw) {
  const base = raw.replace(/\/+$/, "");
  return base.replace(/\/v1beta\/openai$/i, "").replace(/\/v1beta$/i, "").replace(/\/openai$/i, "");
}

// Keys Gemini's function-declaration schema (an OpenAPI subset) accepts. Anything else (for
// example additionalProperties or $schema) is rejected by the API, so it is dropped here.
const SCHEMA_KEYS = new Set(["type", "format", "description", "nullable", "enum", "properties", "required", "items", "minItems", "maxItems", "minimum", "maximum", "anyOf", "title"]);

export function toGeminiSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  if ("$ref" in schema) throw unsupported("gemini", "Tool schemas that use $ref are not supported by the Gemini adapter. Inline the referenced schema.");
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!SCHEMA_KEYS.has(key)) continue;
    if (key === "properties") {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toGeminiSchema(v)]));
    } else if (key === "type" && Array.isArray(value)) {
      const types = value.filter((t) => t !== "null");
      out.type = types[0] ?? "string";
      if (value.includes("null")) out.nullable = true;
    } else if (key === "items" || key === "anyOf") {
      out[key] = toGeminiSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const hasProperties = (schema) => schema && typeof schema === "object" && schema.properties && Object.keys(schema.properties).length > 0;

export class GeminiProvider extends BaseProvider {
  constructor({ apiKey, baseUrl = GEMINI_DEFAULT_BASE_URL, freeCatalog, ...options } = {}) {
    super({ id: "gemini", displayName: "Google Gemini", ...options });
    this.apiKey = apiKey;
    this.baseUrl = normalizeGeminiBaseUrl(baseUrl);
    this.freeCatalog = freeCatalog;
  }

  get configured() {
    return Boolean(this.apiKey);
  }
  get unconfiguredReason() {
    return "GEMINI_API_KEY is not set";
  }
  get secrets() {
    return [this.apiKey];
  }
  freeEligibility(model) {
    if (!this.freeCatalog?.isFree(this.id, model?.id)) {
      return { eligible: false, reason: "official_free_catalog_not_verified" };
    }
    return { eligible: true, reason: "official_free_catalog" };
  }
  get features() {
    // JSON mode yes. Schema-constrained output is not implemented in this adapter yet.
    // Images must be supplied inline (base64); remote image URLs are not fetched by the adapter.
    return { streaming: true, toolCalling: true, imageInput: true, jsonMode: true, structuredOutput: false, modelDiscovery: true };
  }

  // The key travels in a header, never in the URL, so it cannot leak into logs or error text.
  #headers() {
    return { "content-type": "application/json", "x-goog-api-key": this.apiKey };
  }
  #modelUrl(model, action) {
    return `${this.baseUrl}/${API_VERSION}/models/${encodeURIComponent(model.replace(/^models\//, ""))}:${action}`;
  }
  #extractMessage(parsed) {
    const err = parsed?.error;
    return err ? { message: err.message, code: err.status ?? err.code } : undefined;
  }

  buildBody(request) {
    const body = { contents: this.#mapContents(request.messages) };
    const system = request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).filter(Boolean);
    if (system.length) body.systemInstruction = { parts: system.map((text) => ({ text })) };

    const generationConfig = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.topP !== undefined) generationConfig.topP = request.topP;
    if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
    if (request.seed !== undefined) generationConfig.seed = request.seed;
    if (request.stop?.length) generationConfig.stopSequences = request.stop;
    if (request.responseFormat?.type === "json_object") generationConfig.responseMimeType = "application/json";
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

    if (request.tools?.length) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => {
            const declaration = { name: t.name, description: t.description };
            const parameters = toGeminiSchema(t.parameters);
            if (hasProperties(parameters)) declaration.parameters = parameters; // Gemini rejects empty object schemas
            return declaration;
          })
        }
      ];
      if (request.toolChoice) {
        const choice = request.toolChoice;
        const config = choice === "auto" ? { mode: "AUTO" } : choice === "none" ? { mode: "NONE" } : choice === "required" ? { mode: "ANY" } : { mode: "ANY", allowedFunctionNames: [choice.name] };
        body.toolConfig = { functionCallingConfig: config };
      }
    }
    return body;
  }

  #mapContents(messages) {
    const contents = [];
    const names = new Map(); // toolCallId -> function name, from assistant turns seen so far
    let responseGroup = null;

    for (const [index, m] of messages.entries()) {
      if (m.role === "system") continue;
      if (m.role === "tool") {
        const name = m.name ?? names.get(m.toolCallId);
        if (!name) throw invalidRequest(`messages[${index}] is a tool result whose function name cannot be determined (no matching assistant tool call and no name).`);
        if (!responseGroup) {
          responseGroup = { role: "user", parts: [] };
          contents.push(responseGroup);
        }
        responseGroup.parts.push({ functionResponse: { name, response: toResponseObject(m.content) } });
        continue;
      }
      responseGroup = null; // parallel tool results must share ONE content block; anything else ends the group

      if (m.role === "assistant") {
        const parts = [];
        const text = textOf(m.content);
        const textSignature = m.providerMetadata?.thoughtSignature;
        if (text || textSignature) {
          const part = { text };
          if (textSignature) part.thoughtSignature = textSignature; // must go back in the exact part it came from
          parts.push(part);
        }
        for (const call of m.toolCalls ?? []) {
          names.set(call.id, call.name);
          const part = { functionCall: { name: call.name, args: call.arguments } };
          if (call.providerMetadata?.thoughtSignature) part.thoughtSignature = call.providerMetadata.thoughtSignature;
          parts.push(part);
        }
        if (parts.length) contents.push({ role: "model", parts });
        continue;
      }

      const parts = typeof m.content === "string" ? [{ text: m.content }] : m.content.map(mapUserPart);
      contents.push({ role: "user", parts });
    }
    return contents;
  }

  #parseCandidate(json) {
    if (json?.error) throw this.#bodyError(json.error);
    const candidate = json?.candidates?.[0];
    if (!candidate) {
      const block = json?.promptFeedback?.blockReason;
      if (block) throw new ProviderError({ kind: ErrorKind.CONTENT_FILTERED, providerId: this.id, code: block, message: `${this.displayName} blocked the prompt (${block}).` });
      throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} returned no candidates.` });
    }
    return candidate;
  }

  #bodyError(error) {
    return new ProviderError({ kind: ErrorKind.SERVER_ERROR, providerId: this.id, code: error?.status, message: `${this.displayName} reported an error: ${error?.message ?? "unknown error"}` });
  }

  #usage(json) {
    const u = json?.usageMetadata;
    if (!u) return null;
    const promptTokens = typeof u.promptTokenCount === "number" && Number.isFinite(u.promptTokenCount)
      ? u.promptTokenCount + (typeof u.toolUsePromptTokenCount === "number" && Number.isFinite(u.toolUsePromptTokenCount) ? u.toolUsePromptTokenCount : 0)
      : null;
    const usage = providerUsage({
      input: promptTokens,
      output: u.candidatesTokenCount,
      total: u.totalTokenCount,
      reasoning: u.thoughtsTokenCount,
      cachedInput: u.cachedContentTokenCount
    });
    return usage.source === "provider" ? usage : null;
  }

  #mapFinish(reason, hasToolCalls) {
    switch (reason) {
      case "STOP":
        return hasToolCalls ? FinishReason.TOOL_CALLS : FinishReason.STOP;
      case "MAX_TOKENS":
      case "CONTINUATION":
        return FinishReason.LENGTH;
      case "SAFETY":
      case "RECITATION":
      case "BLOCKLIST":
      case "PROHIBITED_CONTENT":
      case "SPII":
      case "IMAGE_SAFETY":
      case "LANGUAGE":
      case "ESCALATION":
      case "PUP_LIMITED_DISABLED":
        return FinishReason.CONTENT_FILTER;
      case "MALFORMED_FUNCTION_CALL":
      case "MALFORMED_RESPONSE":
      case "UNEXPECTED_TOOL_CALL":
      case "TOO_MANY_TOOL_CALLS":
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, code: reason, message: `${this.displayName} ended the response abnormally (${reason}).` });
      case "MISSING_THOUGHT_SIGNATURE":
        throw new ProviderError({ kind: ErrorKind.INVALID_REQUEST, providerId: this.id, code: reason, message: `${this.displayName} rejected the history: a required thought signature was missing from a tool call. Pass tool calls back exactly as returned.` });
      default:
        return hasToolCalls ? FinishReason.TOOL_CALLS : FinishReason.OTHER;
    }
  }

  // Folds the parts of one candidate into the accumulator. Used for both whole responses and
  // each streamed chunk, so the two paths cannot drift apart.
  #absorbParts(parts, acc, emit) {
    for (const part of parts ?? []) {
      if (part.thought === true) continue; // thought summaries are not part of the answer
      if (typeof part.text === "string") {
        if (part.text) {
          acc.text += part.text;
          emit?.({ type: "text", delta: part.text });
        }
        if (part.thoughtSignature) acc.textSignature = part.thoughtSignature;
      }
      if (part.functionCall) {
        const toolCall = {
          id: part.functionCall.id || `call_${acc.toolCalls.length}`,
          name: part.functionCall.name ?? "",
          arguments: part.functionCall.args && typeof part.functionCall.args === "object" ? part.functionCall.args : {},
          providerMetadata: part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : undefined
        };
        acc.toolCalls.push(toolCall);
        emit?.({ type: "tool_call", toolCall });
      }
    }
  }

  #finalResponse(acc, finishReason, usage, json) {
    return {
      id: json?.responseId ?? acc.id,
      text: acc.text,
      toolCalls: acc.toolCalls,
      finishReason: this.#mapFinish(finishReason, acc.toolCalls.length > 0),
      usage: usage ?? unavailableUsage(),
      providerMetadata: acc.textSignature ? { thoughtSignature: acc.textSignature } : undefined
    };
  }

  async _generate(request, { signal, timeoutMs }) {
    const { response, scope } = await sendRequest({
      fetchImpl: this.fetchImpl,
      url: this.#modelUrl(request.model, "generateContent"),
      headers: this.#headers(),
      body: this.buildBody(request),
      timeoutMs,
      signal,
      providerId: this.id,
      secrets: this.secrets,
      extractMessage: (p) => this.#extractMessage(p)
    });
    try {
      const json = await readJson(response, { scope, providerId: this.id, secrets: this.secrets });
      const candidate = this.#parseCandidate(json);
      const acc = { text: "", toolCalls: [], textSignature: undefined };
      this.#absorbParts(candidate.content?.parts, acc);
      return this.#finalResponse(acc, candidate.finishReason, this.#usage(json), json);
    } finally {
      scope.dispose();
    }
  }

  async *_stream(request, { signal, timeoutMs, idleTimeoutMs }) {
    const { response, scope } = await sendRequest({
      fetchImpl: this.fetchImpl,
      url: `${this.#modelUrl(request.model, "streamGenerateContent")}?alt=sse`,
      headers: { ...this.#headers(), accept: "text/event-stream" },
      body: this.buildBody(request),
      timeoutMs,
      signal,
      providerId: this.id,
      secrets: this.secrets,
      extractMessage: (p) => this.#extractMessage(p)
    });

    let completed = false;
    try {
      scope.arm(idleTimeoutMs);
      const acc = { id: undefined, text: "", toolCalls: [], textSignature: undefined };
      let finish;
      let usage = null;
      let sawCandidate = false;
      const queue = [];
      const emit = (event) => queue.push(event);

      for await (const evt of parseSse(response.body, { providerId: this.id, onChunk: () => scope.arm(idleTimeoutMs) })) {
        let chunk;
        try {
          chunk = JSON.parse(evt.data);
        } catch (cause) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} sent a malformed streaming event.`, cause });
        }
        const candidate = this.#parseCandidate(chunk);
        sawCandidate = true;
        acc.id ??= chunk.responseId;
        const u = this.#usage(chunk);
        if (u) usage = u; // cumulative: the last one wins
        this.#absorbParts(candidate.content?.parts, acc, emit);
        if (candidate.finishReason) finish = candidate.finishReason;
        while (queue.length) yield queue.shift();
      }

      if (!sawCandidate || !finish) {
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} ended the stream before finishing the response.` });
      }
      if (usage) yield { type: "usage", usage };
      completed = true;
      yield { type: "done", response: this.#finalResponse(acc, finish, usage, null) };
    } catch (error) {
      throw toProviderError(error, { scope, providerId: this.id, secrets: this.secrets });
    } finally {
      if (!completed) scope.cancel();
      scope.dispose();
    }
  }

  async _listModels({ signal, timeoutMs }) {
    const out = [];
    let pageToken;
    for (let page = 0; page < 20; page += 1) {
      const url = `${this.baseUrl}/${API_VERSION}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
      const { response, scope } = await sendRequest({
        fetchImpl: this.fetchImpl,
        url,
        method: "GET",
        headers: this.#headers(),
        timeoutMs,
        signal,
        providerId: this.id,
        secrets: this.secrets,
        extractMessage: (p) => this.#extractMessage(p)
      });
      let json;
      try {
        json = await readJson(response, { scope, providerId: this.id, secrets: this.secrets });
      } finally {
        scope.dispose();
      }
      for (const raw of json?.models ?? []) {
        const descriptor = this.#mapModel(raw);
        if (descriptor) out.push(descriptor);
      }
      pageToken = json?.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  #mapModel(raw) {
    if (!raw || typeof raw.name !== "string") return null;
    const id = raw.name.replace(/^models\//, "");
    const methods = new Set([...(raw.supportedGenerationMethods ?? []), ...(raw.supportedActions ?? [])]);
    const D = Confidence.DECLARED;
    const A = Confidence.ASSUMED;

    let kind = ModelKind.OTHER;
    const capabilities = {};
    if (methods.has("generateContent")) {
      kind = /tts/i.test(id) ? ModelKind.SPEECH : ModelKind.CHAT;
      if (kind === ModelKind.CHAT) {
        capabilities[Capability.TEXT_GENERATION] = D;
        capabilities[Capability.STREAMING] = A;
        if (raw.thinking === true) capabilities[Capability.REASONING] = D;
        // Google states that input capabilities differ between models and the list does not say
        // which, so these are assumptions for the family. Declare exact support in the models
        // config where it matters.
        capabilities[Capability.TOOL_CALLING] = A;
        capabilities[Capability.JSON_MODE] = A;
        capabilities[Capability.IMAGE_UNDERSTANDING] = A;
        capabilities[Capability.AUDIO_UNDERSTANDING] = A;
        capabilities[Capability.DOCUMENT_ANALYSIS] = A;
        capabilities[Capability.MULTIMODAL] = A;
      } else {
        capabilities[Capability.SPEECH_GENERATION] = A;
      }
    } else if ([...methods].some((m) => /embed/i.test(m))) {
      kind = ModelKind.EMBEDDING;
      capabilities[Capability.EMBEDDINGS] = D;
    }

    return makeModelDescriptor({
      id,
      displayName: raw.displayName,
      kind,
      contextWindow: raw.inputTokenLimit,
      maxOutputTokens: raw.outputTokenLimit,
      capabilities
    });
  }
}

function mapUserPart(part) {
  if (part.type === "text") return { text: part.text };
  if (part.type === "image") return { inlineData: { mimeType: part.mimeType, data: part.data } };
  throw unsupported("gemini", "Remote image URLs are not fetched by the Gemini adapter. Download the image through the SSRF-protected fetcher and pass it as inline base64 data.");
}

function toResponseObject(content) {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through: plain text result
  }
  return { result: content };
}
