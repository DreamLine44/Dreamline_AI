// Shapes returned by every provider adapter.
//
// Response:
//   { id, providerId, model, text, toolCalls: [{ id, name, arguments, rawArguments?, argumentsError?, providerMetadata? }],
//     finishReason: "stop"|"length"|"tool_calls"|"content_filter"|"other", usage, latencyMs, providerMetadata? }
// Stream events (async iterable; always ends with exactly one "done" event, or throws):
//   { type: "text", delta } | { type: "tool_call", toolCall } | { type: "usage", usage } | { type: "done", response }

export const FinishReason = Object.freeze({
  STOP: "stop",
  LENGTH: "length",
  TOOL_CALLS: "tool_calls",
  CONTENT_FILTER: "content_filter",
  OTHER: "other"
});

export const UsageSource = Object.freeze({
  PROVIDER: "provider", // the provider reported these numbers
  UNAVAILABLE: "unavailable" // the provider reported nothing; callers may estimate, but must label it as estimated
});

export function unavailableUsage() {
  return { inputTokens: null, outputTokens: null, totalTokens: null, reasoningTokens: null, cachedInputTokens: null, source: UsageSource.UNAVAILABLE };
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

export function providerUsage({ input, output, total, reasoning, cachedInput }) {
  const inputTokens = num(input);
  const outputTokens = num(output);
  let totalTokens = num(total);
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) totalTokens = inputTokens + outputTokens;
  if (inputTokens === null && outputTokens === null && totalTokens === null) return unavailableUsage();
  return { inputTokens, outputTokens, totalTokens, reasoningTokens: num(reasoning), cachedInputTokens: num(cachedInput), source: UsageSource.PROVIDER };
}

// Tool-call arguments arrive as a JSON string from OpenAI-style providers. A model can produce
// invalid JSON; we report that instead of pretending the call is well-formed.
export function parseToolArguments(raw) {
  if (raw && typeof raw === "object") return { arguments: raw };
  const text = typeof raw === "string" && raw.trim() ? raw : "{}";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { arguments: parsed, rawArguments: text };
    return { arguments: {}, rawArguments: text, argumentsError: "Tool arguments were not a JSON object." };
  } catch {
    return { arguments: {}, rawArguments: text, argumentsError: "Tool arguments were not valid JSON." };
  }
}
