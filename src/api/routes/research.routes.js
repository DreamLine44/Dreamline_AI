import { Router } from "express";
import mongoose from "mongoose";
import { AppError } from "../../core/errors/AppError.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { clientAbortScope } from "../../core/http/sse.js";
import { logger } from "../../core/utils/logger.js";
import { createJobSearchQuery, normalizeJobOpportunities } from "../../research/jobSearch.js";
import { normalizeConversationSources } from "../../conversations/sources.js";

function selectedWebsiteExtractionProvider(service) {
  const configuredProviders = service.websiteExtractionStatuses?.filter((provider) => provider.configured === true) ?? [];
  return configuredProviders.find((provider) => provider.id === service.websiteExtractionProvider?.id)
    ?? configuredProviders[0]
    ?? null;
}

function canonicalResearchUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

async function readPlaceResearchPages(service, sources, signal) {
  const selectedProvider = selectedWebsiteExtractionProvider(service);
  const pageReads = {
    attempted: 0,
    succeeded: 0,
    provider: selectedProvider?.name ?? null
  };
  if (!selectedProvider || typeof service.extractWebsite !== "function") return { sources, pageReads };

  const uniqueSources = [];
  const seenUrls = new Set();
  for (const source of sources) {
    const url = canonicalResearchUrl(source.url);
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    uniqueSources.push({ ...source, url });
    if (uniqueSources.length === 3) break;
  }
  pageReads.attempted = uniqueSources.length;
  const extracted = await Promise.all(uniqueSources.map(async (source) => {
    try {
      const result = await service.extractWebsite(source.url, { signal, providerId: selectedProvider.id });
      if (typeof result?.content !== "string" || !result.content.trim()) return null;
      return {
        ...source,
        title: typeof result.source?.title === "string" && result.source.title.trim()
          ? result.source.title.slice(0, 240)
          : source.title,
        content: result.content.slice(0, 4000),
        pageRead: true
      };
    } catch (error) {
      if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
      const errorCode = /^[A-Z0-9_]{1,80}$/.test(error?.code ?? "") ? error.code : "WEBSITE_EXTRACTION_FAILED";
      logger.warn("place_research_page_read_failed", { providerId: selectedProvider.id, errorCode });
      return null;
    }
  }));
  const extractedByUrl = new Map(extracted.filter(Boolean).map((source) => [source.url, source]));
  pageReads.succeeded = extractedByUrl.size;
  return {
    sources: sources.map((source) => extractedByUrl.get(canonicalResearchUrl(source.url)) ?? source),
    pageReads
  };
}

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
  const jobSearchLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 3,
    message: "Job search is limited to 3 searches per hour. Each search can use every configured web provider.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });
  const placeResearchLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    message: "Live place and address research is limited to 10 searches per hour.",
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
        deepResearchProvider: service?.deepResearchProvider?.id ?? null,
        deepResearchProviders: service?.deepResearchProviderStatuses ?? []
      }
    });
  });

  router.post("/places", placeResearchLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    for (const key of Object.keys(body)) {
      if (!["query", "readPages"].includes(key)) {
        throw new AppError(`Unknown place research field: ${key}.`, 400, "INVALID_PLACE_RESEARCH_INPUT");
      }
    }
    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query || query.length > 500) {
      throw new AppError("Provide a place, business, landmark, or address to research (up to 500 characters).", 400, "INVALID_PLACE_RESEARCH_INPUT");
    }
    if (body.readPages !== undefined && typeof body.readPages !== "boolean") {
      throw new AppError("The readPages field must be a boolean.", 400, "INVALID_PLACE_RESEARCH_INPUT");
    }

    const service = resolveService(req);
    if (typeof service?.webSearchAll !== "function" || service.configured !== true) {
      throw new AppError("Live place research is unavailable. Configure at least one web-search provider.", 503, "PLACE_RESEARCH_UNAVAILABLE");
    }
    const scope = clientAbortScope(req, res);
    try {
      const result = await service.webSearchAll(query, { signal: scope.signal });
      if (scope.signal.aborted || res.destroyed) return;
      const { sources, pageReads } = body.readPages === true
        ? await readPlaceResearchPages(service, result.sources, scope.signal)
        : {
            sources: result.sources,
            pageReads: { attempted: 0, succeeded: 0, provider: null }
          };
      if (scope.signal.aborted || res.destroyed) return;
      res.status(200).json({
        success: true,
        data: {
          query,
          searchedAt: new Date().toISOString(),
          partial: result.partial === true,
          providers: result.providers,
          pageReads,
          sources
        }
      });
    } finally {
      scope.dispose();
    }
  }));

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

  router.post("/jobs", jobSearchLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    for (const key of Object.keys(body)) {
      if (!["role", "location"].includes(key)) {
        throw new AppError(`Unknown job search field: ${key}.`, 400, "INVALID_JOB_SEARCH_INPUT");
      }
    }

    const role = typeof body.role === "string" ? body.role.trim() : "";
    const location = typeof body.location === "string" ? body.location.trim() : "";
    if (!role || role.length > 160 || !location || location.length > 160) {
      throw new AppError("Provide a job title or keywords and a country or region, each up to 160 characters.", 400, "INVALID_JOB_SEARCH_INPUT");
    }

    const service = resolveService(req);
    const providers = service?.providerStatuses?.filter((provider) => provider.configured === true) ?? [];
    if (typeof service?.webSearch !== "function" || !providers.length) {
      throw new AppError("Live job search is unavailable. Configure at least one web search provider.", 503, "JOB_SEARCH_UNAVAILABLE");
    }

    const scope = clientAbortScope(req, res);
    try {
      const query = createJobSearchQuery(role, location);
      let results;
      try {
        results = await Promise.all(providers.map(async (provider, rank) => {
          try {
            const result = await service.webSearch(query, { signal: scope.signal, providerId: provider.id });
            return {
              provider,
              rank,
              sources: Array.isArray(result?.sources) ? result.sources : [],
              errorCode: null
            };
          } catch (error) {
            if (scope.signal.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
            const errorCode = /^[A-Z0-9_]{1,80}$/.test(error?.code ?? "") ? error.code : "WEB_SEARCH_FAILED";
            logger.warn("job_search_provider_failed", { providerId: provider.id, errorCode });
            return { provider, rank, sources: [], errorCode };
          }
        }));
      } catch (error) {
        if (scope.signal.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) return;
        throw error;
      }

      if (scope.signal.aborted || res.destroyed) return;
      const successful = results.filter((result) => !result.errorCode);
      if (!successful.length) {
        throw new AppError("Every configured web search provider failed. Check provider status or try again later.", 502, "JOB_SEARCH_PROVIDERS_FAILED", {
          providers: results.map(({ provider, errorCode }) => ({ id: provider.id, name: provider.name, errorCode }))
        });
      }

      const selectedProvider = selectedWebsiteExtractionProvider(service);
      const pageReads = { attempted: 0, succeeded: 0, provider: selectedProvider?.name ?? null };
      const extractedContent = new Map();
      if (selectedProvider && typeof service.extractWebsite === "function") {
        const uniqueSources = [];
        const seenUrls = new Set();
        for (const source of successful.flatMap(({ sources }) => sources)) {
          if (typeof source?.url !== "string") continue;
          const url = canonicalResearchUrl(source.url);
          if (!url || seenUrls.has(url)) continue;
          seenUrls.add(url);
          uniqueSources.push({ ...source, url });
          if (uniqueSources.length === 3) break;
        }
        pageReads.attempted = uniqueSources.length;
        let reads;
        try {
          reads = await Promise.all(uniqueSources.map(async (source) => {
            try {
              const result = await service.extractWebsite(source.url, {
                signal: scope.signal,
                providerId: selectedProvider.id
              });
              return { url: source.url, content: result.content, title: result.source?.title };
            } catch (error) {
              if (scope.signal.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
              const errorCode = /^[A-Z0-9_]{1,80}$/.test(error?.code ?? "") ? error.code : "WEBSITE_EXTRACTION_FAILED";
              logger.warn("job_search_page_read_failed", { providerId: selectedProvider.id, errorCode });
              return null;
            }
          }));
        } catch (error) {
          if (scope.signal.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) return;
          throw error;
        }
        if (scope.signal.aborted || res.destroyed) return;
        for (const read of reads) {
          if (!read) continue;
          pageReads.succeeded += 1;
          extractedContent.set(read.url, read);
        }
      }

      const opportunities = normalizeJobOpportunities(
        successful.map(({ provider, rank, sources }) => ({
          provider: provider.id,
          rank,
          sources: sources.map((source) => {
            let url;
            try {
              url = new URL(source.url);
              url.hash = "";
            } catch {
              return source;
            }
            const extracted = extractedContent.get(url.href);
            return extracted
              ? { ...source, title: extracted.title || source.title, content: extracted.content, pageRead: true }
              : source;
          })
        })),
        { role, location }
      );
      res.status(200).json({
        success: true,
        data: {
          role,
          location,
          searchedAt: new Date().toISOString(),
          pageReads,
          opportunities,
          providers: results.map(({ provider, sources, errorCode }) => ({
            id: provider.id,
            name: provider.name,
            status: errorCode ? "failed" : "searched",
            resultCount: sources.length,
            ...(errorCode ? { errorCode } : {})
          })),
          notice: "These are live search leads, not verified job offers. Up to three public source pages may be read to find more details. Confirm the location, recruiting status, application link, contact details, salary and deadline on the source page. A source date is not necessarily the job posting date; missing details were not inferred."
        }
      });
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
      throw new AppError("Deep Research is unavailable. Configure TAVILY_API_KEY for Tavily Deep Research or at least one live web-search provider.", 503, "DEEP_RESEARCH_UNAVAILABLE");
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
      const sources = normalizeConversationSources(providerTask.sources ?? [], { limit: 100 });
      const providers = normalizeResearchProviderStatuses(providerTask.providers ?? []);
      task = await store.update({
        userId: req.auth.userId,
        taskId,
        changes: {
          providerRequestId: providerTask.requestId ?? null,
          providerId: providerTask.providerId ?? null,
          status: providerTask.status,
          sources,
          providers,
          ...(providerTask.status === "completed" ? { report: providerTask.report } : {})
        }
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

    const result = await service.getDeepResearchTask(task.providerRequestId, { providerId: task.providerId });
    const changes = { status: result.status };
    if (result.status === "completed") {
      changes.report = result.report;
      changes.sources = normalizeConversationSources([
        ...(task.sources ?? []),
        ...(result.sources ?? []).map((source) => ({
          ...source,
          provider: source.provider ?? task.providerId ?? service.deepResearchProvider?.id
        }))
      ], { limit: 100 });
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
    ...(task.providers?.length ? { providers: task.providers } : {}),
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
    ...(task.providers?.length ? { providers: task.providers } : {}),
    ...(task.usageCredits !== null && task.usageCredits !== undefined ? { usageCredits: task.usageCredits } : {})
  };
}

function normalizeResearchProviderStatuses(providers) {
  if (!Array.isArray(providers)) return [];
  return providers.flatMap((provider) => {
    if (!provider || typeof provider.id !== "string" || !["searched", "failed"].includes(provider.status)) return [];
    return [{
      id: provider.id,
      name: typeof provider.name === "string" ? provider.name.slice(0, 80) : provider.id,
      status: provider.status,
      resultCount: Number.isInteger(provider.resultCount) && provider.resultCount >= 0 ? provider.resultCount : 0,
      ...(typeof provider.errorCode === "string" ? { errorCode: provider.errorCode.slice(0, 80) } : {})
    }];
  });
}

export default createResearchRouter();
