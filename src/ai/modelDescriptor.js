import { Capability, Confidence, LONG_CONTEXT_TOKENS, ModelKind } from "./capabilities.js";

// What an adapter reports for each model it can see. Adapters only describe what the provider
// actually told them (confidence "declared") or what they are guessing (confidence "assumed").
export function makeModelDescriptor({
  id,
  displayName,
  kind = ModelKind.CHAT,
  contextWindow,
  maxOutputTokens,
  capabilities = {},
  pricing,
  available = true,
  deprecatesAt
}) {
  if (typeof id !== "string" || !id) throw new Error("A model descriptor needs an id.");
  const caps = { ...capabilities };
  const positive = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
  const window = positive(contextWindow);
  if (window && window >= LONG_CONTEXT_TOKENS && kind === ModelKind.CHAT) caps[Capability.LONG_CONTEXT] ??= Confidence.DECLARED;
  return Object.freeze({
    id,
    displayName: displayName || id,
    kind,
    contextWindow: window,
    maxOutputTokens: positive(maxOutputTokens),
    capabilities: Object.freeze(caps),
    pricing,
    available: available !== false,
    deprecatesAt
  });
}

// OpenRouter prices are USD-per-token strings; negative values mean "varies" (e.g. auto-router).
export function perMillionTokens(perTokenString) {
  if (perTokenString === null || perTokenString === undefined) return undefined;
  if (typeof perTokenString === "string" && !perTokenString.trim()) return undefined;
  if (typeof perTokenString !== "string" && typeof perTokenString !== "number") return undefined;
  const value = Number(perTokenString);
  return Number.isFinite(value) && value >= 0 ? Number((value * 1_000_000).toFixed(6)) : undefined;
}
