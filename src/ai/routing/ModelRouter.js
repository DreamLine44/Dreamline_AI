import { Capability, Confidence, ModelKind } from "../capabilities.js";
import { ModelStatus } from "../registry/ModelRegistry.js";
import { requestUsesImages } from "../request.js";
import { Complexity, TaskType } from "./classifyTask.js";

// Chooses and ranks the models that may serve a request. It answers two different questions:
//   1. Which models are ALLOWED?  (hard requirements: capabilities the request needs, adapter
//      support, context size, health, policy). Anything failing these is never returned.
//   2. Of the allowed ones, which is BEST?  (soft scoring: task fit, latency, reliability, cost,
//      operator priority, user preference). The cheapest or fastest model is not automatically chosen.
// Every decision is returned with its reasons so routing can be audited.

export const DEFAULT_WEIGHTS = Object.freeze({
  low: { quality: 0.2, latency: 0.4, reliability: 0.25, cost: 0.1, priority: 0.15 },
  medium: { quality: 0.3, latency: 0.3, reliability: 0.25, cost: 0.1, priority: 0.05 },
  high: { quality: 0.45, latency: 0.25, reliability: 0.2, cost: 0.05, priority: 0.05 }
});

const ADAPTER_FEATURE_FOR = { tools: "toolCalling", images: "imageInput", imageGeneration: "imageGeneration", json_object: "jsonMode", json_schema: "structuredOutput", stream: "streaming" };
const DEFAULT_OUTPUT_RESERVE = 1024;
const ESTIMATE_SAFETY = 1.1; // token estimates are heuristics; leave headroom
const ASSUMED_PENALTY = 0.6;
const MAX_REJECTION_DETAILS = 50;

function diversifyProviders(candidates) {
  const firstByProvider = [];
  const remaining = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const providerId = candidate.model.providerId;
    if (seen.has(providerId)) remaining.push(candidate);
    else {
      seen.add(providerId);
      firstByProvider.push(candidate);
    }
  }
  return [...firstByProvider, ...remaining];
}

/** What the REQUEST itself demands, independent of any heuristic. */
export function deriveRequirements(request, { stream = false, kind = ModelKind.CHAT } = {}) {
  const imageGeneration = kind === ModelKind.IMAGE_GENERATION;
  const capabilities = new Set([imageGeneration ? Capability.IMAGE_GENERATION : Capability.TEXT_GENERATION]);
  const features = [];
  if (imageGeneration) features.push("imageGeneration");
  if (request.tools?.length) { capabilities.add(Capability.TOOL_CALLING); features.push("tools"); }
  if (requestUsesImages(request)) { capabilities.add(Capability.IMAGE_UNDERSTANDING); features.push("images"); }
  if (request.responseFormat?.type === "json_object") { capabilities.add(Capability.JSON_MODE); features.push("json_object"); }
  if (request.responseFormat?.type === "json_schema") { capabilities.add(Capability.STRUCTURED_OUTPUT); features.push("json_schema"); }
  if (stream) { capabilities.add(Capability.STREAMING); features.push("stream"); }
  return { capabilities: [...capabilities], features };
}

const clamp01 = (n) => Math.max(0, Math.min(1, n));

export class ModelRouter {
  constructor({ models, providers, health, routing = {}, freePolicy }) {
    this.models = models;
    this.providers = providers;
    this.health = health;
    this.freePolicy = freePolicy;
    this.providerPriority = routing.providerPriority ?? [];
    this.modelPriority = routing.modelPriority ?? [];
    this.outputReserve = routing.outputReserve ?? DEFAULT_OUTPUT_RESERVE;
    this.weights = {
      low: { ...DEFAULT_WEIGHTS.low, ...routing.weights?.low },
      medium: { ...DEFAULT_WEIGHTS.medium, ...routing.weights?.medium },
      high: { ...DEFAULT_WEIGHTS.high, ...routing.weights?.high }
    };
  }

  /**
   * @param request           validated request (messages, tools, responseFormat, maxOutputTokens)
   * @param task              { type, complexity } from classifyTask
   * @param sizes             { inputTokens, minInputTokens } - estimates for the full history and for the
   *                          smallest viable version of it (system + latest turn)
   * @param capabilityPolicy  "prefer_trusted" (default: models whose required capabilities are only
   *                          assumed are ranked lower, not excluded) | "strict" (trusted only)
   */
  select({ request, task, stream = false, sizes = {}, preferences = {}, manualModel, capabilityPolicy = "prefer_trusted", extraCapabilities = [], exclude = [], kind = ModelKind.CHAT }) {
    const req = deriveRequirements(request, { stream, kind });
    const required = [...new Set([...req.capabilities, ...extraCapabilities])];
    const reserve = request.maxOutputTokens ?? this.outputReserve;
    const fullInput = Math.ceil((sizes.inputTokens ?? 0) * ESTIMATE_SAFETY);
    const minInput = Math.ceil((sizes.minInputTokens ?? sizes.inputTokens ?? 0) * ESTIMATE_SAFETY);

    const rejected = [];
    const counts = {};
    const reject = (model, reason, extra = {}) => {
      counts[reason] = (counts[reason] ?? 0) + 1;
      if (rejected.length < MAX_REJECTION_DETAILS) rejected.push({ ref: model.ref, reason, ...extra });
    };

    const pool = manualModel ? [this.models.get(manualModel)].filter(Boolean) : this.models.list();
    if (manualModel && !pool.length) {
      return { candidates: [], rejected: [{ ref: manualModel, reason: "unknown_model" }], rejectionSummary: { unknown_model: 1 }, requirements: { ...req, required }, notes: [] };
    }

    const candidates = [];
    for (const m of pool) {
      if (!manualModel && m.kind !== kind) continue;
      if (manualModel && m.kind !== kind) { reject(m, `not_a_${kind}_model`); continue; }
      if (exclude.includes(m.ref)) { reject(m, "excluded"); continue; }
      if (m.status !== ModelStatus.AVAILABLE) {
        if (manualModel || m.status === ModelStatus.DISABLED) reject(m, `status_${m.status}`);
        else counts[`status_${m.status}`] = (counts[`status_${m.status}`] ?? 0) + 1;
        continue;
      }
      if (preferences.avoidProviders?.includes(m.providerId)) { reject(m, "avoided_by_user"); continue; }

      const provider = this.providers.get(m.providerId);
      if (!provider?.configured) { reject(m, "provider_not_configured"); continue; }
      const eligibility = this.freePolicy?.isEligible(m, provider) ?? { eligible: true };
      if (!eligibility.eligible) { reject(m, "free_policy_ineligible", { reason: eligibility.reason }); continue; }
      const unsupported = req.features.find((f) => !provider.features[ADAPTER_FEATURE_FOR[f]]);
      if (unsupported) { reject(m, `adapter_does_not_support_${unsupported}`); continue; }

      const missing = required.filter((c) => !(c in m.capabilities));
      if (missing.length) { reject(m, `missing_capability_${missing[0]}`); continue; }
      // Text generation is what "chat model" means, and streaming support is guaranteed by the adapter
      // (checked above), so neither needs a trust check. Capabilities that genuinely vary between
      // models (tools, images, JSON...) do: those being only "assumed" is what we flag.
      const assumed = required.filter((c) => c !== Capability.TEXT_GENERATION && c !== Capability.STREAMING && m.capabilities[c] === Confidence.ASSUMED);
      if (assumed.length && capabilityPolicy === "strict") { reject(m, `capability_only_assumed_${assumed[0]}`); continue; }

      if (m.contextWindow && minInput + reserve > m.contextWindow) { reject(m, "context_window_too_small", { contextWindow: m.contextWindow }); continue; }
      if (m.maxOutputTokens && request.maxOutputTokens && request.maxOutputTokens > m.maxOutputTokens) { reject(m, "max_output_tokens_too_large", { limit: m.maxOutputTokens }); continue; }

      const health = this.health.peek(m.providerId, m.ref);
      if (!health.available) { reject(m, `health_${health.reason}`, { retryAt: health.retryAt }); continue; }

      candidates.push({ model: m, assumed, recovering: Boolean(health.recovering), fitsWhole: !m.contextWindow || fullInput + reserve <= m.contextWindow });
    }

    const scored = candidates.map((c) => this.#score(c, task, preferences));
    scored.sort((a, b) => b.score - a.score || a.model.ref.localeCompare(b.model.ref));
    const diversified = diversifyProviders(scored);

    const notes = [];
    if (diversified.some((c) => c.assumed.length)) notes.push("Some candidates rely on capabilities that are only assumed (not declared by the provider or the operator); they are ranked lower.");
    return { candidates: diversified, rejected, rejectionSummary: counts, requirements: { ...req, required }, notes };
  }

  #score({ model: m, assumed, recovering, fitsWhole }, task, preferences) {
    const complexity = task?.complexity ?? Complexity.MEDIUM;
    const w = this.weights[complexity] ?? this.weights.medium;

    let quality = 0.5;
    const has = (cap) => cap in m.capabilities;
    if (task?.type === TaskType.REASONING && has(Capability.REASONING)) quality += 0.25;
    if (task?.type === TaskType.CODING && (has(Capability.CODING) || m.tags.includes("coding"))) quality += 0.25;
    if (complexity === Complexity.HIGH) {
      if (has(Capability.REASONING)) quality += 0.15;
      if (m.contextWindow >= 100_000) quality += 0.1;
      if (m.tags.includes("strong")) quality += 0.1;
    }
    if (complexity === Complexity.LOW && m.tags.includes("fast")) quality += 0.1;
    if (!fitsWhole) quality -= 0.1; // older turns will have to be dropped for this model
    quality = clamp01(quality);

    const stats = this.health.routingStats(m.providerId, m.ref);
    const latency = stats.latencyMs == null ? 0.5 : 1 / (1 + stats.latencyMs / 3000);
    const reliability = stats.successRate == null ? 0.7 : stats.successRate;

    const p = m.pricing;
    const blended = p && Number.isFinite(p.inputPerMillionTokens) && Number.isFinite(p.outputPerMillionTokens) ? p.inputPerMillionTokens + p.outputPerMillionTokens : null;
    const cost = blended == null ? 0.5 : blended === 0 ? 1 : 1 / (1 + blended / 10);

    let priority = 0.3;
    const mi = this.modelPriority.indexOf(m.ref);
    const pi = this.providerPriority.indexOf(m.providerId);
    if (mi !== -1) priority = 1 - mi / this.modelPriority.length;
    else if (pi !== -1) priority = 0.8 * (1 - pi / this.providerPriority.length);

    const sum = w.quality + w.latency + w.reliability + w.cost + w.priority;
    let score = (w.quality * quality + w.latency * latency + w.reliability * reliability + w.cost * cost + w.priority * priority) / sum;

    const reasons = [];
    if (preferences.models?.includes(m.ref)) { score += 0.5; reasons.push("preferred model"); }
    else if (preferences.providers?.includes(m.providerId)) { score += 0.3; reasons.push("preferred provider"); }
    if (assumed.length) { score *= ASSUMED_PENALTY; reasons.push(`capability only assumed: ${assumed.join(", ")}`); }
    if (recovering) reasons.push("provider is recovering (probe)");
    if (!fitsWhole) reasons.push("older messages will be trimmed to fit");

    const round = (n) => Number(n.toFixed(3));
    return { model: m, score: round(score), assumed, breakdown: { quality: round(quality), latency: round(latency), reliability: round(reliability), cost: round(cost), priority: round(priority) }, reasons };
  }
}
