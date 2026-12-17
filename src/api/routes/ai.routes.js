import { Router } from "express";
import { AppError } from "../../core/errors/AppError.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { logger } from "../../core/utils/logger.js";
import { clientAbortScope, writeSse } from "../../core/http/sse.js";

const REQUEST_FIELDS = [
  "messages",
  "tools",
  "toolChoice",
  "responseFormat",
  "maxOutputTokens",
  "temperature",
  "topP",
  "stop",
  "seed",
  "task"
];

function requestInput(req, signal) {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const input = {
    userId: req.auth.userId,
    requestId: req.id,
    requestType: "chat",
    signal
  };
  for (const field of REQUEST_FIELDS) {
    if (Object.hasOwn(body, field)) input[field] = body[field];
  }
  return input;
}

function getService(req, resolver) {
  const service = resolver(req);
  if (!service) throw new AppError("The AI service is not available.", 503, "AI_SERVICE_UNAVAILABLE");
  return service;
}

function streamError(error, requestId) {
  const operational = error?.isOperational === true;
  const statusCode = operational && Number.isInteger(error.statusCode) ? error.statusCode : 500;
  return {
    success: false,
    error: {
      code: statusCode >= 500 ? "INTERNAL_ERROR" : operational ? error.code : "INTERNAL_ERROR",
      message: statusCode >= 500 ? "The AI stream failed. Please try again." : error.message,
    },
    requestId
  };
}

export function createAiRouter({
  authenticate = requireAuth,
  resolveService = (req) => req.app.locals.ai?.service,
  resolveRuntime = (req) => req.app.locals.ai
} = {}) {
  const router = Router();
  const imageGenerationLimit = createRateLimiter({
    windowMs: 60_000,
    limit: 3,
    message: "Image generation is limited to three requests per minute."
  });

  router.get("/providers", authenticate, asyncHandler(async (req, res) => {
    if (req.auth?.role !== "admin") {
      throw new AppError("Not found.", 404, "NOT_FOUND");
    }
    const runtime = resolveRuntime(req);
    if (!runtime) throw new AppError("The AI service is not available.", 503, "AI_SERVICE_UNAVAILABLE");
    await runtime.ensureModelsReady?.();
    const providers = runtime.providers.describe().map((provider) => ({
      id: provider.id,
      configured: provider.configured,
      features: provider.features,
      ...(provider.unconfiguredReason ? { unconfiguredReason: provider.unconfiguredReason } : {}),
      discovery: provider.discovery
        ? {
            state: provider.discovery.state,
            ...(provider.discovery.at ? { at: new Date(provider.discovery.at).toISOString() } : {}),
            ...(provider.discovery.count !== undefined ? { modelCount: provider.discovery.count } : {}),
            ...(provider.discovery.errorKind ? { errorKind: provider.discovery.errorKind } : {})
          }
        : { state: "never" }
    }));
    const allModels = runtime.models.list();
    const modelDiagnostics = allModels.map((model) => {
      const provider = runtime.providers.get(model.providerId);
      const freeEligibility = runtime.freeModels?.isEligible(model, provider);
      const health = runtime.health?.peek(model.providerId, model.ref);
      return {
        ref: model.ref,
        displayName: model.displayName,
        status: model.status,
        ...(model.statusReason ? { statusReason: model.statusReason } : {}),
        kind: model.kind,
        capabilities: model.capabilities,
        freeEligible: freeEligibility?.eligible ?? true,
        ...(freeEligibility?.reason ? { freeEligibilityReason: freeEligibility.reason } : {}),
        ...(health ? { health } : {})
      };
    });
    const allowedModels = allModels
      .filter((model) => model.status === "available")
      .filter((model) => runtime.freeModels?.isEligible(model, runtime.providers.get(model.providerId)).eligible ?? true)
      .map((model) => model.ref);
    res.status(200).json({
      success: true,
      data: {
        providers,
        models: modelDiagnostics.slice(0, 250),
        totalModels: modelDiagnostics.length,
        modelsTruncated: modelDiagnostics.length > 250,
        allowedModels,
        policy: runtime.config.freeOnlyMode ? "free-only" : "allowlist",
        discoveryOnStart: runtime.config.discoverOnStart,
        freePool: runtime.freeModels?.describe() ?? { enabled: false, catalog: { providers: {} } },
        health: runtime.health?.snapshot() ?? {}
      }
    });
  }));

  router.post("/generate", authenticate, asyncHandler(async (req, res) => {
    const scope = clientAbortScope(req, res);
    try {
      const result = await getService(req, resolveService).generate(requestInput(req, scope.signal));
      if (!res.destroyed) res.status(200).json({ success: true, data: { text: result.text } });
    } catch (error) {
      if (!scope.signal.aborted && !res.destroyed) throw error;
    } finally {
      scope.dispose();
    }
  }));

  router.post("/images/generate", authenticate, imageGenerationLimit, asyncHandler(async (req, res) => {
    const scope = clientAbortScope(req, res);
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const result = await getService(req, resolveService).generateImage({
        prompt: body.prompt,
        size: body.size,
        userId: req.auth.userId,
        requestId: req.id,
        requestType: "image_generation",
        signal: scope.signal
      });
      if (!res.destroyed) res.status(200).json({ success: true, data: { image: result.image } });
    } catch (error) {
      if (!scope.signal.aborted && !res.destroyed) throw error;
    } finally {
      scope.dispose();
    }
  }));

  router.post("/stream", authenticate, asyncHandler(async (req, res, nextMiddleware) => {
    const scope = clientAbortScope(req, res);
    let iterator;
    try {
      const service = getService(req, resolveService);
      iterator = service.stream(requestInput(req, scope.signal))[Symbol.asyncIterator]();
      let step = await iterator.next();
      if (scope.signal.aborted || res.destroyed) return;
      if (step.done) {
        res.status(204).end();
        return;
      }

      res.status(200).set({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.flushHeaders();
      while (!step.done && !scope.signal.aborted && !res.destroyed) {
        const event = step.value;
        if (event.type === "text") {
          if (!await writeSse(res, { type: "text", delta: event.delta }, scope.signal)) break;
        } else if (event.type === "done") {
          if (!await writeSse(res, {
            type: "done",
            response: { text: event.response?.text }
          }, scope.signal)) break;
        }
        step = await iterator.next();
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch (error) {
      if (scope.signal.aborted || res.destroyed) return;
      if (!res.headersSent) {
        nextMiddleware(error);
        return;
      }
      await writeSse(res, { type: "error", ...streamError(error, req.id) }, scope.signal);
      if (!res.destroyed && !res.writableEnded) res.end();
    } finally {
      scope.dispose();
      if (iterator?.return) {
        try {
          await iterator.return();
        } catch (error) {
          logger.warn("ai_stream_cleanup_failed", { errorName: error?.name });
        }
      }
    }
  }));

  return router;
}

export default createAiRouter();
