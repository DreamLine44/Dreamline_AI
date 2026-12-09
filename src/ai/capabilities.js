// What a model can do. Routing must only pick models that declare what a task needs.

export const Capability = Object.freeze({
  TEXT_GENERATION: "text_generation",
  REASONING: "reasoning",
  CODING: "coding",
  CODE_REVIEW: "code_review",
  DEBUGGING: "debugging",
  LONG_CONTEXT: "long_context",
  JSON_MODE: "json_mode", // output is valid JSON
  STRUCTURED_OUTPUT: "structured_output", // output conforms to a supplied JSON schema
  TOOL_CALLING: "tool_calling", // function calling and tool calling are the same capability here
  STREAMING: "streaming",
  IMAGE_UNDERSTANDING: "image_understanding",
  AUDIO_UNDERSTANDING: "audio_understanding",
  SPEECH_GENERATION: "speech_generation",
  TRANSCRIPTION: "transcription",
  EMBEDDINGS: "embeddings",
  IMAGE_GENERATION: "image_generation",
  DOCUMENT_ANALYSIS: "document_analysis",
  MULTIMODAL: "multimodal"
});

export const ALL_CAPABILITIES = Object.freeze(Object.values(Capability));

// Where a capability claim came from. Provider APIs rarely list every capability, so adapters
// sometimes have to assume. Routing can demand a minimum confidence.
//   declared   - the provider's own API/metadata says so
//   configured - the operator said so in the models config file
//   assumed    - an adapter heuristic (e.g. from a model-id pattern); treat as a hint
export const Confidence = Object.freeze({
  DECLARED: "declared",
  CONFIGURED: "configured",
  ASSUMED: "assumed"
});

const RANK = { [Confidence.ASSUMED]: 1, [Confidence.CONFIGURED]: 2, [Confidence.DECLARED]: 2 };

export function meetsConfidence(actual, minimum = Confidence.ASSUMED) {
  return (RANK[actual] ?? 0) >= (RANK[minimum] ?? 1);
}

export const ModelKind = Object.freeze({
  CHAT: "chat",
  EMBEDDING: "embedding",
  TRANSCRIPTION: "transcription",
  SPEECH: "speech",
  IMAGE_GENERATION: "image_generation",
  MODERATION: "moderation",
  OTHER: "other"
});

export const LONG_CONTEXT_TOKENS = 100_000;

export function isCapability(value) {
  return ALL_CAPABILITIES.includes(value);
}
