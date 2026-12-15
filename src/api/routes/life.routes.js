import { Router } from "express";
import mongoose from "mongoose";
import { AppError } from "../../core/errors/AppError.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { LIFE_MEMORY_CATEGORIES } from "../../database/models/LifeMemory.js";
import { isSensitiveLifeContent } from "../../life/autoLifeMemory.js";
import { mongoLifeMemoryStore } from "../../life/lifeMemory.store.js";

const TITLE_MAX = 120;
const CONTENT_MAX = 32_000;
const TAG_MAX = 8;
const TAG_LENGTH_MAX = 40;
const LIST_MAX = 100;

function memoryView(memory) {
  return {
    id: String(memory._id ?? memory.id),
    title: memory.title,
    content: memory.content,
    category: memory.category,
    occurredAt: memory.occurredAt ? new Date(memory.occurredAt).toISOString().slice(0, 10) : null,
    tags: memory.tags ?? [],
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt
  };
}

function validateDate(value) {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError("occurredAt must be a calendar date in YYYY-MM-DD format.", 400, "INVALID_LIFE_MEMORY");
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AppError("occurredAt must be a valid calendar date.", 400, "INVALID_LIFE_MEMORY");
  }
  return parsed;
}

function validateMemory(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Life memory details must be an object.", 400, "INVALID_LIFE_MEMORY");
  }
  const allowed = ["title", "content", "category", "occurredAt", "tags"];
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AppError("Life memory contains an unsupported field.", 400, "INVALID_LIFE_MEMORY");
  }
  const changes = {};
  if (Object.hasOwn(body, "title")) {
    if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > TITLE_MAX) {
      throw new AppError(`title must be between 1 and ${TITLE_MAX} characters.`, 400, "INVALID_LIFE_MEMORY");
    }
    changes.title = body.title.trim();
  } else if (!partial) {
    throw new AppError("title is required.", 400, "INVALID_LIFE_MEMORY");
  }
  if (Object.hasOwn(body, "content")) {
    if (typeof body.content !== "string" || !body.content.trim() || body.content.trim().length > CONTENT_MAX) {
      throw new AppError(`content must be between 1 and ${CONTENT_MAX} characters.`, 400, "INVALID_LIFE_MEMORY");
    }
    changes.content = body.content.trim();
  } else if (!partial) {
    throw new AppError("content is required.", 400, "INVALID_LIFE_MEMORY");
  }
  if (Object.hasOwn(body, "category")) {
    if (!LIFE_MEMORY_CATEGORIES.includes(body.category)) {
      throw new AppError(`category must be one of: ${LIFE_MEMORY_CATEGORIES.join(", ")}.`, 400, "INVALID_LIFE_MEMORY");
    }
    changes.category = body.category;
  } else if (!partial) {
    throw new AppError("category is required.", 400, "INVALID_LIFE_MEMORY");
  }
  if (Object.hasOwn(body, "occurredAt")) changes.occurredAt = validateDate(body.occurredAt);
  if (Object.hasOwn(body, "tags")) {
    if (!Array.isArray(body.tags) || body.tags.length > TAG_MAX ||
      body.tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.trim().length > TAG_LENGTH_MAX)) {
      throw new AppError(`tags must contain up to ${TAG_MAX} non-empty strings of at most ${TAG_LENGTH_MAX} characters.`, 400, "INVALID_LIFE_MEMORY");
    }
    changes.tags = [...new Set(body.tags.map((tag) => tag.trim()))];
  }
  const submittedText = [changes.title, changes.content, ...(changes.tags ?? [])]
    .filter(Boolean)
    .join(" ");
  if (isSensitiveLifeContent(submittedText)) {
    throw new AppError(
      "Life memory details must not include passwords, payment card details, or bank/account identifiers.",
      400,
      "SENSITIVE_LIFE_MEMORY"
    );
  }
  if (partial && Object.keys(changes).length === 0) {
    throw new AppError("Provide at least one life memory field to update.", 400, "INVALID_LIFE_MEMORY");
  }
  return changes;
}

function getStore(req, resolver) {
  const store = resolver(req);
  if (!store) throw new AppError("Life memory storage is not available.", 503, "LIFE_MEMORY_UNAVAILABLE");
  return store;
}

export function createLifeRouter({
  authenticate = requireAuth,
  resolveStore = () => mongoLifeMemoryStore
} = {}) {
  const router = Router();
  router.use(authenticate);
  const createLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 40,
    message: "Saving life memories is limited to 40 entries per hour.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });

  router.get("/memories", asyncHandler(async (req, res) => {
    const { limit, before } = req.query;
    if (
      Object.keys(req.query).some((key) => !["limit", "before"].includes(key)) ||
      (limit !== undefined && (
        typeof limit !== "string" || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > LIST_MAX
      )) ||
      (before !== undefined && (typeof before !== "string" || !mongoose.isValidObjectId(before)))
    ) {
      throw new AppError(`Use a limit from 1 to ${LIST_MAX} and a valid before cursor.`, 400, "INVALID_LIFE_MEMORY_QUERY");
    }
    const pageSize = limit === undefined ? 50 : Number(limit);
    const memories = await getStore(req, resolveStore).list({
      userId: req.auth.userId,
      limit: pageSize + 1,
      before
    });
    const hasMore = memories.length > pageSize;
    const page = hasMore ? memories.slice(0, pageSize) : memories;
    res.status(200).json({
      success: true,
      data: {
        memories: page.map(memoryView),
        nextBefore: hasMore ? String(page[page.length - 1]._id ?? page[page.length - 1].id) : null
      }
    });
  }));

  router.post("/memories", createLimit, asyncHandler(async (req, res) => {
    const memory = await getStore(req, resolveStore).create({
      userId: req.auth.userId,
      ...validateMemory(req.body)
    });
    if (!memory) throw new AppError("Life memory storage is not available.", 503, "LIFE_MEMORY_UNAVAILABLE");
    res.status(201).json({ success: true, data: { memory: memoryView(memory) } });
  }));

  router.patch("/memories/:memoryId", asyncHandler(async (req, res) => {
    const memory = await getStore(req, resolveStore).update({
      userId: req.auth.userId,
      memoryId: req.params.memoryId,
      changes: validateMemory(req.body, { partial: true })
    });
    if (!memory) throw new AppError("The life memory was not found.", 404, "LIFE_MEMORY_NOT_FOUND");
    res.status(200).json({ success: true, data: { memory: memoryView(memory) } });
  }));

  router.delete("/memories/:memoryId", asyncHandler(async (req, res) => {
    if (!await getStore(req, resolveStore).delete({ userId: req.auth.userId, memoryId: req.params.memoryId })) {
      throw new AppError("The life memory was not found.", 404, "LIFE_MEMORY_NOT_FOUND");
    }
    res.status(200).json({ success: true, data: { deleted: true } });
  }));

  return router;
}

export default createLifeRouter();
