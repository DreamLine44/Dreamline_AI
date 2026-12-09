import { invalidRequest, unsupported } from "./errors.js";

// The provider-neutral request every adapter accepts. This validates it once, centrally, so
// adapters can trust their input and malformed requests never reach a provider.
//
//   {
//     model: "provider-native-model-id",
//     messages: [{ role: "system"|"user"|"assistant"|"tool", content: string | Part[],
//                  toolCalls?: [{ id, name, arguments: object, providerMetadata? }],   // assistant only
//                  toolCallId?, name?,                                                  // tool only
//                  providerMetadata? }],
//     temperature?, topP?, maxOutputTokens?, stop?: string[], seed?,
//     responseFormat?: { type: "text"|"json_object"|"json_schema", name?, schema? },
//     tools?: [{ name, description?, parameters }], toolChoice?: "auto"|"none"|"required"|{ name },
//   }
//   Part = { type: "text", text } | { type: "image", mimeType, data(base64) } | { type: "image_url", url }

export const LIMITS = Object.freeze({
  maxMessages: 1000,
  maxTools: 128,
  maxStop: 4,
  maxImageBase64Chars: 28 * 1024 * 1024 // ~20 MB of image data
});
export const IMAGE_GENERATION_LIMITS = Object.freeze({
  promptBytes: 4000,
  outputBytes: 8 * 1024 * 1024,
  sizes: Object.freeze(["1024x1024"])
});

const ROLES = new Set(["system", "user", "assistant", "tool"]);
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function number(value, name, { min, max, integer = false, exclusiveMin = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalidRequest(`${name} must be a number.`);
  if (integer && !Number.isInteger(value)) throw invalidRequest(`${name} must be a whole number.`);
  if (min !== undefined && (exclusiveMin ? value <= min : value < min)) throw invalidRequest(`${name} must be ${exclusiveMin ? "greater than" : "at least"} ${min}.`);
  if (max !== undefined && value > max) throw invalidRequest(`${name} must be at most ${max}.`);
  return value;
}

function normalizePart(part, index) {
  if (!isObject(part)) throw invalidRequest(`messages[${index}] has a content part that is not an object.`);
  if (part.type === "text") {
    if (typeof part.text !== "string") throw invalidRequest(`messages[${index}] text part needs a string "text".`);
    return { type: "text", text: part.text };
  }
  if (part.type === "image") {
    if (!IMAGE_MIME.has(part.mimeType)) throw invalidRequest(`messages[${index}] image mimeType must be one of ${[...IMAGE_MIME].join(", ")}.`);
    if (typeof part.data !== "string" || !part.data || part.data.length > LIMITS.maxImageBase64Chars || !BASE64.test(part.data)) {
      throw invalidRequest(`messages[${index}] image data must be a base64 string within the size limit.`);
    }
    return { type: "image", mimeType: part.mimeType, data: part.data };
  }
  if (part.type === "image_url") {
    let url;
    try {
      url = new URL(part.url);
    } catch {
      throw invalidRequest(`messages[${index}] image_url needs a valid URL.`);
    }
    if (url.protocol !== "https:") throw invalidRequest(`messages[${index}] image_url must use https.`);
    return { type: "image_url", url: url.href };
  }
  if (part.type === "audio") throw unsupported(undefined, "Audio payloads are not accepted by this API. Use browser speech dictation to send a text transcript instead.");
  throw invalidRequest(`messages[${index}] has an unknown content part type "${part.type}".`);
}

function normalizeMessage(message, index) {
  if (!isObject(message)) throw invalidRequest(`messages[${index}] must be an object.`);
  if (!ROLES.has(message.role)) throw invalidRequest(`messages[${index}].role must be one of ${[...ROLES].join(", ")}.`);
  const out = { role: message.role };

  if (typeof message.content === "string") out.content = message.content;
  else if (Array.isArray(message.content)) out.content = message.content.map((part) => normalizePart(part, index));
  else if (message.content === undefined || message.content === null) out.content = "";
  else throw invalidRequest(`messages[${index}].content must be a string or an array of parts.`);

  if (message.role === "system" && Array.isArray(out.content)) {
    if (out.content.some((p) => p.type !== "text")) throw invalidRequest(`messages[${index}] system messages may only contain text.`);
  }
  if (message.role === "tool") {
    if (typeof message.toolCallId !== "string" || !message.toolCallId) throw invalidRequest(`messages[${index}] tool messages need a toolCallId.`);
    if (typeof out.content !== "string") throw invalidRequest(`messages[${index}] tool message content must be a string.`);
    out.toolCallId = message.toolCallId;
    if (message.name !== undefined) out.name = String(message.name);
  }
  if (message.toolCalls !== undefined) {
    if (message.role !== "assistant") throw invalidRequest(`messages[${index}] only assistant messages may have toolCalls.`);
    if (!Array.isArray(message.toolCalls)) throw invalidRequest(`messages[${index}].toolCalls must be an array.`);
    out.toolCalls = message.toolCalls.map((call, i) => {
      if (!isObject(call) || typeof call.id !== "string" || !call.id || !TOOL_NAME.test(call.name ?? "") || !isObject(call.arguments)) {
        throw invalidRequest(`messages[${index}].toolCalls[${i}] needs a string id, a valid name and an object "arguments".`);
      }
      return { id: call.id, name: call.name, arguments: call.arguments, providerMetadata: isObject(call.providerMetadata) ? call.providerMetadata : undefined };
    });
  }
  if (isObject(message.providerMetadata)) out.providerMetadata = message.providerMetadata;
  return out;
}

function normalizeTools(tools) {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools) || tools.length > LIMITS.maxTools) throw invalidRequest(`tools must be an array of at most ${LIMITS.maxTools} tools.`);
  const seen = new Set();
  return tools.map((tool, i) => {
    if (!isObject(tool) || !TOOL_NAME.test(tool.name ?? "")) throw invalidRequest(`tools[${i}].name must match ${TOOL_NAME}.`);
    if (seen.has(tool.name)) throw invalidRequest(`tools[${i}].name "${tool.name}" is duplicated.`);
    seen.add(tool.name);
    if (tool.description !== undefined && typeof tool.description !== "string") throw invalidRequest(`tools[${i}].description must be a string.`);
    const parameters = tool.parameters ?? { type: "object", properties: {} };
    if (!isObject(parameters)) throw invalidRequest(`tools[${i}].parameters must be a JSON-schema object.`);
    return { name: tool.name, description: tool.description ?? "", parameters };
  });
}

function normalizeToolChoice(choice, tools) {
  if (choice === undefined) return undefined;
  if (!tools?.length) throw invalidRequest("toolChoice was given without any tools.");
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  if (isObject(choice) && typeof choice.name === "string") {
    if (!tools.some((t) => t.name === choice.name)) throw invalidRequest(`toolChoice names "${choice.name}", which is not in tools.`);
    return { name: choice.name };
  }
  throw invalidRequest('toolChoice must be "auto", "none", "required" or { name }.');
}

function normalizeResponseFormat(format) {
  if (format === undefined) return undefined;
  if (!isObject(format)) throw invalidRequest("responseFormat must be an object.");
  if (format.type === "text" || format.type === "json_object") return { type: format.type };
  if (format.type === "json_schema") {
    if (!isObject(format.schema)) throw invalidRequest("responseFormat.schema must be a JSON-schema object.");
    return { type: "json_schema", name: typeof format.name === "string" && format.name ? format.name : "response", schema: format.schema };
  }
  throw invalidRequest('responseFormat.type must be "text", "json_object" or "json_schema".');
}

export function normalizeGenerateRequest(input) {
  if (!isObject(input)) throw invalidRequest("The request must be an object.");
  if (typeof input.model !== "string" || !input.model.trim()) throw invalidRequest("model is required.");
  if (!Array.isArray(input.messages) || !input.messages.length) throw invalidRequest("messages must be a non-empty array.");
  if (input.messages.length > LIMITS.maxMessages) throw invalidRequest(`messages may contain at most ${LIMITS.maxMessages} items.`);

  const messages = input.messages.map(normalizeMessage);
  if (!messages.some((m) => m.role === "user" || m.role === "tool")) throw invalidRequest("messages must contain at least one user or tool message.");

  const tools = normalizeTools(input.tools);
  const stop = input.stop === undefined ? undefined : Array.isArray(input.stop) ? input.stop : null;
  if (stop === null || (stop && (stop.length > LIMITS.maxStop || stop.some((s) => typeof s !== "string" || !s)))) {
    throw invalidRequest(`stop must be an array of at most ${LIMITS.maxStop} non-empty strings.`);
  }

  return Object.freeze({
    model: input.model.trim(),
    messages,
    temperature: number(input.temperature, "temperature", { min: 0, max: 2 }),
    topP: number(input.topP, "topP", { min: 0, max: 1 }),
    maxOutputTokens: number(input.maxOutputTokens, "maxOutputTokens", { min: 1, integer: true }),
    seed: number(input.seed, "seed", { integer: true }),
    stop,
    responseFormat: normalizeResponseFormat(input.responseFormat),
    tools,
    toolChoice: normalizeToolChoice(input.toolChoice, tools)
  });
}

export function normalizeImageGenerationRequest(input) {
  if (!isObject(input)) throw invalidRequest("The image request must be an object.");
  if (typeof input.prompt !== "string" || !input.prompt.trim() || Buffer.byteLength(input.prompt.trim(), "utf8") > IMAGE_GENERATION_LIMITS.promptBytes) {
    throw invalidRequest(`prompt must be a non-empty string of at most ${IMAGE_GENERATION_LIMITS.promptBytes} bytes.`);
  }
  const size = input.size ?? IMAGE_GENERATION_LIMITS.sizes[0];
  if (!IMAGE_GENERATION_LIMITS.sizes.includes(size)) {
    throw invalidRequest(`size must be one of ${IMAGE_GENERATION_LIMITS.sizes.join(", ")}.`);
  }
  return Object.freeze({ prompt: input.prompt.trim(), size });
}

export function requestUsesImages(request) {
  return request.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image" || p.type === "image_url"));
}

export function textOf(content) {
  if (typeof content === "string") return content;
  return content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
}
