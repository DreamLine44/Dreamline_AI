import { Router } from "express";
import mongoose from "mongoose";
import { AppError } from "../../core/errors/AppError.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { clientAbortScope } from "../../core/http/sse.js";

export function createResearchRouter({
  authenticate = requireAuth,
  resolveService = (req) => req.app.locals.internetIntelligence,
  resolveTaskStore = (req) => req.app.locals.researchTaskStore
} = {}) {
  const router = Router();
  router.use(authenticate);
  const createLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 3,
    message: "Deep research is limited to 3 new tasks per hour to control credit usage.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });
  const pollLimit = createRateLimiter({
    windowMs: 60 * 1000,
    limit: 60,
    message: "Research status checks are limited to 60 per minute.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });
  const extractionLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: "Website extraction is limited to 5 pages per hour to control provider usage.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });

  router.get("/status", (req, res) => {
    const service = resolveService(req);
    res.status(200).json({
      success: true,
      data: {
        enabled: service?.configured === true,
        provider: service?.providerName ?? null,
        providers: service?.providerStatuses ?? [],
        semanticSearchProvider: service?.semanticSearchProvider ?? null,
        websiteExtractionEnabled: service?.websiteExtractionConfigured === true,
        websiteExtractionProvider: service?.websiteExtractionConfigured
          ? service.websiteExtractionProvider?.id ?? null
          : null,
        websiteExtractionProviders: service?.websiteExtractionStatuses ?? [],
        deepResearchEnabled: service?.deepResearchConfigured === true,
        deepResearchProvider: service?.deepResearchProvider?.id ?? null
      }
    });
  });

  router.post("/extract", extractionLimit, asyncHandler(async (req, res) => {
    const scope = clientAbortScope(req, res);
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      for (const key of Object.keys(body)) {
        if (key !== "url") {
          throw new AppError(`Unknown website extraction field: ${key}.`, 400, "INVALID_WEBSITE_EXTRACTION_INPUT");
        }
      }
      if (typeof body.url !== "string" || !body.url.trim() || body.url.length > 2048) {
        throw new AppError("Provide a website URL between 1 and 2048 characters.", 400, "INVALID_WEBSITE_EXTRACTION_INPUT");
      }

      const service = resolveService(req);
      if (typeof service?.extractWebsite !== "function") {
        throw new AppError("Website extraction is not configured.", 503, "WEBSITE_EXTRACTION_UNAVAILABLE");
      }
      const result = await service.extractWebsite(body.url, { signal: scope.signal });
      if (!scope.signal.aborted && !res.destroyed) res.status(200).json({ success: true, data: result });
    } catch (error) {
      if (!scope.signal.aborted && !res.destroyed) throw error;
    } finally {
      scope.dispose();
    }
  }));

  router.get("/tasks", pollLimit, asyncHandler(async (req, res) => {
    const query = req.query ?? {};
    if (
      Object.keys(query).some((key) => !["limit", "before"].includes(key)) ||
      (query.limit !== undefined && (
        typeof query.limit !== "string" ||
        !/^\d+$/.test(query.limit) ||
        Number(query.limit) < 1 ||
        Number(query.limit) > 50
      )) ||
      (query.before !== undefined && (
        typeof query.before !== "string" ||
        !mongoose.isValidObjectId(query.before)
      ))
    ) {
      throw new AppError("Use a limit from 1 to 50 and a valid before cursor.", 400, "INVALID_RESEARCH_LIST_QUERY");
    }

    const store = resolveTaskStore(req);
    if (!store || typeof store.listRecent !== "function") {
      throw new AppError("Research task storage is not available.", 503, "RESEARCH_STORAGE_UNAVAILABLE");
    }
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    const tasks = await store.listRecent({
      userId: req.auth.userId,
      limit: limit + 1,
      before: query.before
    });
    const hasMore = tasks.length > limit;
    const page = hasMore ? tasks.slice(0, limit) : tasks;
    res.status(200).json({
      success: true,
      data: {
        tasks: page.map(publicTaskSummary),
        nextBefore: hasMore ? String(page[page.length - 1]._id) : null
      }
    });
  }));

  router.post("/tasks", createLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    for (const key of Object.keys(body)) {
      if (!["input", "model", "confirmHighCost"].includes(key)) {
        throw new AppError(`Unknown research task field: ${key}.`, 400, "INVALID_RESEARCH_INPUT");
      }
    }
    const input = typeof body.input === "string" ? body.input.trim() : "";
    const model = body.model ?? "mini";
    if (body.confirmHighCost !== undefined && typeof body.confirmHighCost !== "boolean") {
      throw new AppError("confirmHighCost must be true or false.", 400, "INVALID_RESEARCH_COST_CONFIRMATION");
    }
    const idempotencyKey = req.get("Idempotency-Key")?.trim();
    if (!input || input.length > 4000) {
      throw new AppError("Research input must be between 1 and 4000 characters.", 400, "INVALID_RESEARCH_INPUT");
    }
    if (!["mini", "pro"].includes(model)) {
      throw new AppError("Research model must be mini or pro.", 400, "INVALID_RESEARCH_MODEL");
    }
    if (model === "pro" && body.confirmHighCost !== true) {
      throw new AppError(
        "Tavily Research pro can use substantially more credits. Set confirmHighCost to true only after checking current provider costs.",
        400,
        "RESEARCH_COST_CONFIRMATION_REQUIRED"
      );
    }
    if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
      throw new AppError("Provide an Idempotency-Key header between 8 and 128 safe characters.", 400, "INVALID_IDEMPOTENCY_KEY");
    }

    const store = resolveTaskStore(req);
    const service = resolveService(req);
    if (!store) throw new AppError("Research task storage is not available.", 503, "RESEARCH_STORAGE_UNAVAILABLE");
    if (!service?.deepResearchConfigured) {
      throw new AppError("Deep research is not configured. Add TAVILY_API_KEY to the server environment.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }

    const existing = await store.findByIdempotencyKey({ userId: req.auth.userId, idempotencyKey });
    if (existing) {
      if (existing.input !== input || existing.model !== model) {
        throw new AppError("This Idempotency-Key was already used with different research input.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      res.status(202).json({ success: true, data: publicTask(existing) });
      return;
    }

    let task;
    let taskId;
    try {
      task = await store.create({
        userId: req.auth.userId,
        idempotencyKey,
        input,
        model
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const duplicate = await store.findByIdempotencyKey({ userId: req.auth.userId, idempotencyKey });
      if (!duplicate) throw error;
      if (duplicate.input !== input || duplicate.model !== model) {
        throw new AppError("This Idempotency-Key was already used with different research input.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      res.status(202).json({ success: true, data: publicTask(duplicate) });
      return;
    }
    if (!task) throw new AppError("Research task could not be saved.", 503, "RESEARCH_STORAGE_UNAVAILABLE");
    taskId = task._id;

    try {
      const providerTask = await service.startDeepResearch(input, { model });
      task = await store.update({
        userId: req.auth.userId,
        taskId,
        changes: { providerRequestId: providerTask.requestId, status: providerTask.status }
      });
      if (!task) throw new AppError("Research task could not be updated.", 503, "RESEARCH_STORAGE_UNAVAILABLE");
    } catch (error) {
      await store.update({
        userId: req.auth.userId,
        taskId,
        changes: { status: "failed", errorCode: error?.code || "RESEARCH_SUBMISSION_FAILED" }
      });
      throw error;
    }

    res.status(202).json({ success: true, data: publicTask(task) });
  }));

  router.get("/tasks/:taskId", pollLimit, asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.taskId)) throw taskNotFound();
    const store = resolveTaskStore(req);
    const service = resolveService(req);
    if (!store) throw new AppError("Research task storage is not available.", 503, "RESEARCH_STORAGE_UNAVAILABLE");
    const task = await store.findOwned({ userId: req.auth.userId, taskId: req.params.taskId });
    if (!task) throw taskNotFound();

    if (["completed", "failed"].includes(task.status)) {
      res.status(200).json({ success: true, data: publicTask(task) });
      return;
    }
    if (!task.providerRequestId) {
      res.status(202).json({ success: true, data: publicTask(task) });
      return;
    }
    if (typeof service?.getDeepResearchTask !== "function") {
      throw new AppError("Deep research status is not available. Check the configured research provider.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }

    const result = await service.getDeepResearchTask(task.providerRequestId);
    const changes = { status: result.status };
    if (result.status === "completed") {
      changes.report = result.report;
      changes.sources = result.sources;
      changes.usageCredits = result.usageCredits ?? null;
    } else if (result.status === "failed") {
      changes.errorCode = "RESEARCH_PROVIDER_FAILED";
      changes.usageCredits = result.usageCredits ?? null;
    } else if (result.usageCredits !== undefined) {
      changes.usageCredits = result.usageCredits;
    }
    const updated = await store.updateProgress({ userId: req.auth.userId, taskId: task._id, changes });
    const current = updated ?? await store.findOwned({ userId: req.auth.userId, taskId: task._id });
    if (!current) throw taskNotFound();
    res.status(current.status === "completed" || current.status === "failed" ? 200 : 202)
      .json({ success: true, data: publicTask(current) });
  }));

  return router;
}

function taskNotFound() {
  return new AppError("The research task was not found.", 404, "RESEARCH_TASK_NOT_FOUND");
}

function publicTask(task) {
  return {
    id: String(task._id),
    input: task.input,
    model: task.model,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.status === "completed" ? { report: task.report, sources: task.sources } : {}),
    ...(task.usageCredits !== null && task.usageCredits !== undefined ? { usageCredits: task.usageCredits } : {}),
    ...(task.status === "failed" ? { errorCode: task.errorCode || "RESEARCH_PROVIDER_FAILED" } : {})
  };
}

function publicTaskSummary(task) {
  return {
    id: String(task._id),
    input: task.input,
    model: task.model,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.usageCredits !== null && task.usageCredits !== undefined ? { usageCredits: task.usageCredits } : {})
  };
}

export default createResearchRouter();
