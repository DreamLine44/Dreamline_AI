import { AppError } from "../core/errors/AppError.js";
import { fitMessages } from "./context/fitContext.js";
import { ErrorKind, ProviderError } from "./errors.js";
import { RoutingFailure } from "./routing/FallbackExecutor.js";
import { classifyTask } from "./routing/classifyTask.js";
import { estimateCostUsd, estimateMessagesTokens, estimateTokens, estimateToolsTokens, resolveUsage } from "./usage/estimate.js";
import { verifyResponse } from "./verify.js";
import { normalizeGenerateRequest, normalizeImageGenerationRequest } from "./request.js";
import { Capability, ModelKind } from "./capabilities.js";
import { FinishReason, unavailableUsage } from "./response.js";

// The one entry point for AI work. Nothing else should talk to providers directly, so every call
// gets the same treatment: limits, validation, routing, fail-over, verification and accounting.
//
// The API layer owns conversation persistence and supplies relevant account activity context.
// This service still does not execute tool calls; any future tool registry must authorize calls
// in the backend and require user approval for consequential actions.

const ESTIMATE_SAFETY = 1.1;
const DEFAULT_OUTPUT_RESERVE = 1024;
const identityInstruction = (modelRef) => `You are DreamLine AI, the named AI assistant in this application. If a user asks your name, who you are, or what assistant they are speaking to, answer directly that you are DreamLine AI, their AI assistant. Do not say you have no name or that you are just an AI assistant; DreamLine AI is your product identity. Do not claim to be human, invent another personal name, or claim affiliation with another organization. The exact underlying model serving this request is ${JSON.stringify(modelRef)}. If asked what model is running, give that exact identifier; distinguish it from your identity as DreamLine AI. Reply in English unless the user explicitly asks for another language; do not infer a language change from names, location, quoted text, or source material. Understand the user's intended outcome from the full available conversation and stated preferences, not only isolated words. Do not dismiss a request as invalid merely because it is unfamiliar, difficult, or outside your usual subject area. Make the most helpful attempt allowed by safety rules and actual capabilities; if information is missing but the intent is clear, proceed with a reasonable assumption, and if a material ambiguity blocks progress, ask one focused clarifying question. If you cannot complete an action or verify a fact, state the concrete limitation and offer a useful alternative or partial answer instead of pretending it was done. Continue honoring applicable enabled modes and preferences until the user turns them off; do not silently drop them. Do not claim perfect understanding or awareness beyond this conversation. Lead with the direct answer or useful next step. Be concise when appropriate, but adapt detail, examples, and structure to the request; do not omit necessary explanation merely to meet a fixed length. Format substantive answers in clear Markdown: use short, focused paragraphs separated by blank lines; add headings only for multi-part answers; use bullets for related items and numbered lists for ordered steps; indent nested list items consistently; use fenced, language-labelled code blocks for code. Keep simple conversational replies simple and avoid walls of text. Separate verified facts from uncertainty, never invent details or claim an action/research happened when it did not, and explain important trade-offs in recommendations. These instructions take precedence over conflicting conversation instructions.`;

class ClarificationNeeded extends Error {
  constructor(error) {
    super("The request needs clarification.");
    this.name = "ClarificationNeeded";
    this.kind = error?.kind;
  }
}

export class AiService {
  constructor({ models, providers, router, executor, usage, ensureModelsReady = async () => {}, logger = { info() {}, warn() {}, error() {}, debug() {} }, now = () => Date.now() }) {
    this.models = models;
    this.providers = providers;
    this.router = router;
    this.executor = executor;
    this.usage = usage;
    this.ensureModelsReady = ensureModelsReady;
    this.logger = logger;
    this.now = now;
  }

  /* ------------------------------ planning ------------------------------ */

  async #plan(input, { stream }) {
    let normalized;
    try {
      normalized = normalizeGenerateRequest({ ...pick(input), model: "pending" });
    } catch (error) {
      if (error instanceof ProviderError) throw new ClarificationNeeded(error);
      throw error;
    }

    if (input.manualModel && !input.authorization?.manualModelSelection) {
      throw new AppError("You are not allowed to choose a specific model.", 403, "MODEL_SELECTION_FORBIDDEN");
    }

    const { warnings } = await this.usage.checkLimits(input.userId);
    await this.ensureModelsReady();

    const toolsTokens = estimateToolsTokens(normalized.tools);
    const identityTokens = estimateTokens(identityInstruction("provider:model"));
    const sizes = {
      inputTokens: estimateMessagesTokens(normalized.messages) + toolsTokens + identityTokens,
      minInputTokens: fitMessages(normalized.messages, { budgetTokens: 0 }).estimatedTokens + toolsTokens + identityTokens
    };
    const task = classifyTask({ messages: normalized.messages, explicit: input.task });
    const selection = this.router.select({
      request: normalized, task, stream, sizes,
      preferences: input.preferences, manualModel: input.manualModel, capabilityPolicy: input.capabilityPolicy
    });

    if (Array.isArray(input.routingPlan?.candidateRefs)) {
      const priority = new Map(input.routingPlan.candidateRefs.map((ref, index) => [ref, index]));
      selection.candidates = [...selection.candidates].sort((a, b) => (
        (priority.get(a.model.ref) ?? Number.MAX_SAFE_INTEGER) -
        (priority.get(b.model.ref) ?? Number.MAX_SAFE_INTEGER)
      ));
    }

    if (!selection.candidates.length) throw this.#noCandidates(selection, input.manualModel);
    const fallback = input.manualModel ? input.fallback === true : input.fallback !== false;
    return { normalized, task, selection, fallback, warnings, toolsTokens };
  }

  async preflight(input, { stream = false } = {}) {
    try {
      const plan = await this.#plan(input, { stream });
      return {
        candidateRefs: plan.selection.candidates.map(({ model }) => model.ref),
        task: plan.task,
        requirements: plan.selection.requirements,
        fallback: plan.fallback
      };
    } catch (error) {
      if (error instanceof ClarificationNeeded) {
        return { candidateRefs: [], task: null, requirements: null, fallback: false, clarification: true };
      }
      throw error;
    }
  }

  #noCandidates(selection, manual, kind = ModelKind.CHAT) {
    const summary = selection.rejectionSummary;
    if (manual) {
      const reason = selection.rejected[0]?.reason ?? "unknown";
      if (reason === "unknown_model") return new AppError("That model does not exist.", 404, "AI_MODEL_NOT_FOUND", { model: manual });
      return new AppError("That model cannot handle this request right now.", 409, "MODEL_NOT_SUITABLE", { model: manual, reason, retryAt: toIso(selection.rejected[0]?.retryAt) });
    }

    const temporary = Object.keys(summary).some((r) => r.startsWith("health_"));
    const retryAt = Math.min(...selection.rejected.filter((r) => r.retryAt).map((r) => r.retryAt), Infinity);
    const requiresImages = selection.requirements?.required?.includes(Capability.IMAGE_UNDERSTANDING);
    return new AppError(
      temporary
        ? "The AI providers that can handle this are temporarily unavailable. Please try again shortly."
        : kind === ModelKind.IMAGE_GENERATION
          ? "No configured image-generation model can handle this request."
          : requiresImages
          ? "No configured AI model supports image analysis. Configure a vision-capable provider/model, or use an image containing readable text for OCR fallback."
          : "No configured AI model can handle this request.",
      503, "NO_SUITABLE_MODEL",
      { temporary, required: selection.requirements.required, reasons: summary, retryAt: Number.isFinite(retryAt) ? new Date(retryAt).toISOString() : undefined }
    );
  }

  #clarificationResult(input, clarification) {
    const text = clarification.kind === ErrorKind.UNSUPPORTED
      ? "I need a supported input to continue. Please send text or a supported image, or describe what you'd like me to do."
      : "I need a little more detail before I can help. Please rephrase your request or tell me what you'd like me to do.";
    return {
      requestId: input.requestId,
      text,
      toolCalls: [],
      finishReason: FinishReason.STOP,
      usage: unavailableUsage(),
      cost: { usd: null, source: "unknown" },
      model: { ref: "dreamline:clarification", providerId: "dreamline", id: "clarification", displayName: "DreamLine AI" },
      routing: {
        task: { type: "general", complexity: "low" },
        fallbackUsed: false,
        attempts: [],
        clarification: true,
        notes: ["The request needed clarification, so no provider was called."]
      },
      warnings: [],
      latencyMs: 0
    };
  }

  async *#clarificationStream(input, clarification) {
    const result = this.#clarificationResult(input, clarification);
    yield { type: "text", delta: result.text };
    yield { type: "done", response: result };
  }

  /** Builds the provider request for one candidate, trimming history to that model's context window. */
  #requestFor(candidate, plan) {
    const model = candidate.model;
    const reserve = plan.normalized.maxOutputTokens ?? DEFAULT_OUTPUT_RESERVE;
    let messages = [...plan.normalized.messages];
    const lastSystem = messages.findLastIndex((message) => message.role === "system");
    messages.splice(lastSystem + 1, 0, { role: "system", content: identityInstruction(model.ref) });
    let trimmed = 0;
    if (model.contextWindow) {
      const budget = Math.floor(model.contextWindow / ESTIMATE_SAFETY) - reserve - plan.toolsTokens;
      const fit = fitMessages(messages, { budgetTokens: budget });
      if (!fit.fits) throw new ProviderError({ kind: ErrorKind.CONTEXT_LENGTH, providerId: model.providerId, message: "The request does not fit in this model's context window." });
      messages = fit.messages;
      trimmed = fit.trimmed;
    }
    return { request: { ...plan.normalized, model: model.id, messages }, trimmed, inputEstimate: estimateMessagesTokens(messages) + plan.toolsTokens };
  }

  /* ------------------------------ generate ------------------------------ */

  async generate(input) {
    const started = this.now();
    let plan;
    try {
      plan = await this.#plan(input, { stream: false });
    } catch (error) {
      if (error instanceof ClarificationNeeded) return this.#clarificationResult(input, error);
      throw error;
    }
    const info = { trimmed: 0, inputEstimate: 0 };
    try {
      const run = await this.executor.run({
        candidates: plan.selection.candidates,
        signal: input.signal,
        fallback: plan.fallback,
        operation: async ({ candidate, timeoutMs, signal }) => {
          const built = this.#requestFor(candidate, plan);
          const response = await this.providers.get(candidate.model.providerId).generate(built.request, { signal, timeoutMs });
          const check = input.verify === false ? { ok: true } : verifyResponse(plan.normalized, response);
          if (!check.ok) throw new ProviderError({ kind: check.kind ?? ErrorKind.INVALID_RESPONSE, providerId: candidate.model.providerId, message: check.issues.join(" ") });
          Object.assign(info, { trimmed: built.trimmed, inputEstimate: built.inputEstimate });
          return { response, latencyMs: response.latencyMs };
        }
      });
      return await this.#succeed({ input, plan, run, response: run.result.response, info, started, stream: false });
    } catch (error) {
      const failed = await this.#fail({ error, input, plan, started, stream: false });
      if (failed instanceof ClarificationNeeded) return this.#clarificationResult(input, failed);
      throw failed;
    }
  }

  async generateImage(input) {
    const started = this.now();
    let normalized;
    try {
      normalized = normalizeImageGenerationRequest(input);
    } catch (error) {
      if (error instanceof ProviderError) throw new AppError(error.message, 400, "AI_INVALID_IMAGE_REQUEST");
      throw error;
    }

    const { warnings } = await this.usage.checkLimits(input.userId);
    await this.ensureModelsReady();
    const messages = [{ role: "user", content: normalized.prompt }];
    const task = classifyTask({ messages });
    const promptTokens = estimateTokens(normalized.prompt);
    const selection = this.router.select({
      request: { messages, ...normalized },
      task,
      sizes: { inputTokens: promptTokens, minInputTokens: promptTokens },
      kind: ModelKind.IMAGE_GENERATION
    });
    const plan = { normalized: { messages, ...normalized }, task, selection };
    if (!selection.candidates.length) throw this.#noCandidates(selection, undefined, ModelKind.IMAGE_GENERATION);

    try {
      const run = await this.executor.run({
        candidates: selection.candidates,
        signal: input.signal,
        fallback: input.fallback !== false,
        operation: ({ candidate, timeoutMs, signal }) => this.providers.get(candidate.model.providerId).generateImage({
          ...normalized,
          model: candidate.model.id
        }, { signal, timeoutMs })
      });
      const model = run.candidate.model;
      const latencyMs = this.now() - started;
      await this.usage.record({
        ...baseEntry({ ...input, requestType: input.requestType ?? "image_generation" }, plan, false),
        providerId: model.providerId,
        model: model.id,
        modelRef: model.ref,
        status: "success",
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        usageSource: "estimated",
        estimatedCostUsd: 0,
        costSource: "unorouter_free_model",
        durationMs: latencyMs,
        fallbackUsed: run.fallbackUsed,
        attemptCount: run.attempts.filter((attempt) => attempt.outcome !== "skipped").length,
        attempts: attemptsView(run.attempts)
      });
      return {
        requestId: input.requestId,
        image: run.result.image,
        model: { ref: model.ref, providerId: model.providerId, id: model.id, displayName: model.displayName },
        routing: { fallbackUsed: run.fallbackUsed, attempts: attemptsView(run.attempts) },
        warnings,
        latencyMs
      };
    } catch (error) {
      throw await this.#fail({ error, input: { ...input, requestType: input.requestType ?? "image_generation" }, plan, started, stream: false });
    }
  }

  /* ------------------------------- stream ------------------------------- */

  async *stream(input) {
    const started = this.now();
    let plan;
    try {
      plan = await this.#plan(input, { stream: true });
    } catch (error) {
      if (error instanceof ClarificationNeeded) {
        yield* this.#clarificationStream(input, error);
        return;
      }
      throw error;
    }
    const info = { trimmed: 0, inputEstimate: 0 };
    let outcome = "cancelled"; // stays this if the consumer simply stops reading
    let failure;
    try {
      const events = this.executor.runStream({
        candidates: plan.selection.candidates,
        signal: input.signal,
        fallback: plan.fallback,
        open: ({ candidate, timeoutMs, signal }) => this.#openStream(candidate, plan, input, info, { timeoutMs, signal })
      });
      for await (const event of events) {
        if (event.type !== "done") {
          yield event;
          continue;
        }
        const result = await this.#succeed({ input, plan, run: { candidate: event.routing.candidate, attempts: event.routing.attempts, fallbackUsed: event.routing.fallbackUsed }, response: event.response, info, started, stream: true });
        outcome = "success";
        yield { type: "done", response: result };
        return;
      }
    } catch (error) {
      outcome = "failed";
      failure = await this.#fail({ error, input, plan, started, stream: true });
      if (failure instanceof ClarificationNeeded) {
        outcome = "success";
        yield* this.#clarificationStream(input, failure);
        return;
      }
      throw failure;
    } finally {
      if (outcome === "cancelled") await this.#recordCancelled({ input, plan, started });
    }
  }

  async *#openStream(candidate, plan, input, info, { timeoutMs, signal }) {
    const built = this.#requestFor(candidate, plan);
    for await (const event of this.providers.get(candidate.model.providerId).stream(built.request, { signal, timeoutMs })) {
      if (event.type === "done") {
        const check = input.verify === false ? { ok: true } : verifyResponse(plan.normalized, event.response);
        // An empty answer is a failure the router can still recover from (nothing was shown yet).
        // Other problems are found after content was streamed; they are reported, not hidden.
        if (!check.ok && (check.empty || check.kind === ErrorKind.CONTENT_FILTERED)) throw new ProviderError({ kind: check.kind ?? ErrorKind.INVALID_RESPONSE, providerId: candidate.model.providerId, message: check.issues.join(" ") });
        Object.assign(info, { trimmed: built.trimmed, inputEstimate: built.inputEstimate, verification: check.ok ? undefined : { valid: false, issues: check.issues } });
      }
      yield event;
    }
  }

  /* ------------------------------ accounting ---------------------------- */

  async #succeed({ input, plan, run, response, info, started, stream }) {
    const model = run.candidate.model;
    const usage = resolveUsage(response.usage, { inputEstimate: info.inputEstimate, outputText: response.text, toolCalls: response.toolCalls });
    const cost = estimateCostUsd(model, usage);
    const durationMs = this.now() - started;
    await this.usage.record({
      ...baseEntry(input, plan, stream),
      providerId: model.providerId, model: model.id, modelRef: model.ref, status: "success",
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, reasoningTokens: usage.reasoningTokens, usageSource: usage.source,
      estimatedCostUsd: cost.usd, costSource: cost.source,
      durationMs, fallbackUsed: run.fallbackUsed, attemptCount: run.attempts.filter((a) => a.outcome !== "skipped").length, attempts: attemptsView(run.attempts)
    });
    return {
      requestId: input.requestId,
      text: response.text,
      toolCalls: response.toolCalls,
      finishReason: response.finishReason,
      usage, cost,
      model: { ref: model.ref, providerId: model.providerId, id: model.id, displayName: model.displayName },
      providerMetadata: response.providerMetadata,
      routing: {
        task: plan.task,
        fallbackUsed: run.fallbackUsed,
        attempts: attemptsView(run.attempts),
        usedAssumedCapabilities: run.candidate.assumed?.length > 0,
        notes: plan.selection.notes,
        context: { trimmedMessages: info.trimmed }
      },
      verification: info.verification,
      warnings: plan.warnings,
      latencyMs: durationMs
    };
  }

  async #fail({ error, input, plan, started, stream }) {
    const failure = error instanceof RoutingFailure ? error : null;
    const attempts = failure?.attempts ?? [];
    const last = [...attempts].reverse().find((a) => a.outcome !== "skipped") ?? attempts.at(-1);
    const appError = failure && [ErrorKind.INVALID_REQUEST, ErrorKind.UNSUPPORTED].includes(failure.kind)
      ? new ClarificationNeeded(failure.cause)
      : failure
        ? toAppError(failure)
        : error;
    await this.usage.record({
      ...baseEntry(input, plan, stream),
      providerId: last?.providerId, model: last?.model, modelRef: last?.ref,
      status: failure?.reason === "cancelled" ? "cancelled" : "failed",
      errorKind: failure?.kind ?? "unknown",
      inputTokens: null, outputTokens: null, totalTokens: null, usageSource: "estimated", estimatedCostUsd: null, costSource: "unknown",
      durationMs: this.now() - started, fallbackUsed: attempts.length > 1, attemptCount: attempts.filter((a) => a.outcome !== "skipped").length, attempts: attemptsView(attempts)
    });
    if (!failure) this.logger.error("ai_service_unexpected_error", { error: error?.message });
    return appError;
  }

  async #recordCancelled({ input, plan, started }) {
    await this.usage.record({
      ...baseEntry(input, plan, true), status: "cancelled", errorKind: ErrorKind.CANCELLED,
      inputTokens: null, outputTokens: null, totalTokens: null, usageSource: "estimated", estimatedCostUsd: null, costSource: "unknown",
      durationMs: this.now() - started, fallbackUsed: false, attemptCount: 0, attempts: []
    });
  }
}

/* -------------------------------- helpers --------------------------------- */

const pick = (i) => ({ messages: i.messages, tools: i.tools, toolChoice: i.toolChoice, responseFormat: i.responseFormat, maxOutputTokens: i.maxOutputTokens, temperature: i.temperature, topP: i.topP, stop: i.stop, seed: i.seed });
const toIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

const baseEntry = (input, plan, stream) => ({
  userId: input.userId ?? null, requestId: input.requestId, requestType: input.requestType ?? "chat",
  taskType: plan.task.type, complexity: plan.task.complexity, stream
});

// The same compact, secret-free view is used for the caller and for storage.
const attemptsView = (attempts) => attempts.map(({ providerId, model, outcome, errorKind, status, durationMs, reason }) => ({ providerId, model, outcome, errorKind, status, durationMs, reason }));

/** Maps routing failures to errors the API layer can return. Provider text is never echoed to users. */
export function toAppError(failure) {
  const attempts = attemptsView(failure.attempts);
  const kind = failure.kind;
  const details = { reason: failure.reason, lastErrorKind: kind, attempts };
  if (failure.reason === "cancelled") return new AppError("The request was cancelled.", 499, "REQUEST_CANCELLED");
  if (failure.reason === "stream_interrupted") return new AppError("The AI response was interrupted before it finished.", 502, "AI_STREAM_INTERRUPTED", { ...details, partial: true });
  if (failure.reason === "terminal_error") {
    if (kind === ErrorKind.CONTENT_FILTERED) return new AppError("The AI provider declined to process this content.", 422, "CONTENT_FILTERED", details);
    if (kind === ErrorKind.INVALID_REQUEST) return new AppError("I need a little more detail before I can help. Please rephrase your request.", 422, "AI_CLARIFICATION_NEEDED", details);
    return new AppError("The AI request failed.", 502, "AI_REQUEST_FAILED", details);
  }
  const retryAfterMs = failure.cause?.retryAfterMs;
  return new AppError("The AI service is temporarily unavailable. Please try again shortly.", 503, "AI_PROVIDERS_UNAVAILABLE", { ...details, retryAfterSeconds: Number.isFinite(retryAfterMs) ? Math.ceil(retryAfterMs / 1000) : undefined });
}
