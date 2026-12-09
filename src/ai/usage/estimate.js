import { UsageSource } from "../response.js";
import { textOf } from "../request.js";

// Token and cost ESTIMATES. These are heuristics for planning (does it fit? roughly what will
// it cost?) and for filling in usage when a provider reports none. Anything derived here is
// labelled "estimated"; it is never presented as provider-reported.

const IMAGE_TOKENS = 800; // a rough per-image allowance; real cost varies by provider and size
const MESSAGE_OVERHEAD_TOKENS = 4;

export function estimateTokens(text) {
  if (!text) return 0;
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii += 1;
    else other += 1; // non-Latin scripts and emoji tokenize far less efficiently than ~4 chars/token
  }
  return Math.ceil(ascii / 4) + other;
}

export function estimateMessageTokens(message) {
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateTokens(textOf(message.content));
  if (Array.isArray(message.content)) tokens += message.content.filter((p) => p.type === "image" || p.type === "image_url").length * IMAGE_TOKENS;
  for (const call of message.toolCalls ?? []) tokens += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.arguments));
  return tokens;
}

export function estimateMessagesTokens(messages) {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

export function estimateToolsTokens(tools) {
  return tools?.length ? estimateTokens(JSON.stringify(tools)) : 0;
}

/**
 * Final usage for an accounting record. Provider numbers are kept as-is when the provider gave a
 * complete picture; otherwise the whole record is an estimate (never a silent mix).
 */
export function resolveUsage(providerUsage, { inputEstimate, outputText = "", toolCalls = [] }) {
  const complete = providerUsage?.source === UsageSource.PROVIDER && providerUsage.inputTokens !== null && providerUsage.outputTokens !== null;
  if (complete) return { ...providerUsage };
  const inputTokens = inputEstimate;
  const outputTokens = estimateTokens(outputText) + toolCalls.reduce((s, c) => s + estimateTokens(c.name) + estimateTokens(JSON.stringify(c.arguments)), 0);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, reasoningTokens: null, cachedInputTokens: null, source: "estimated" };
}

/** USD estimate from provider-published prices (currently only OpenRouter publishes them). */
export function estimateCostUsd(model, usage) {
  const p = model?.pricing;
  if (!p || usage?.inputTokens == null || usage?.outputTokens == null) return { usd: null, source: "unknown" };
  const input = p.inputPerMillionTokens;
  const output = p.outputPerMillionTokens;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return { usd: null, source: "unknown" };
  const usd = (usage.inputTokens * input + usage.outputTokens * output) / 1_000_000;
  return { usd: Number(usd.toFixed(8)), source: usage.source === "provider" ? "estimated_from_provider_pricing" : "estimated_from_estimated_tokens" };
}
