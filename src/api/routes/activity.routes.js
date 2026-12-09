import { Router } from "express";
import { AppError } from "../../core/errors/AppError.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { mongoActivityStore } from "../../activities/activity.store.js";

const STATUSES = ["planned", "in_progress", "paused", "completed"];
const TITLE_MAX = 180;
const NOTES_MAX = 2000;

function activityView(activity) {
  return {
    id: String(activity._id ?? activity.id),
    title: activity.title,
    notes: activity.notes ?? "",
    status: activity.status,
    createdAt: activity.createdAt,
    updatedAt: activity.updatedAt
  };
}

function validateFields(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("Activity details must be an object.", 400, "INVALID_ACTIVITY");
  }
  const allowed = ["title", "notes", "status"];
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AppError("Activity contains an unsupported field.", 400, "INVALID_ACTIVITY");
  }
  const changes = {};
  if (Object.hasOwn(body, "title")) {
    if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > TITLE_MAX) {
      throw new AppError(`title must be between 1 and ${TITLE_MAX} characters.`, 400, "INVALID_ACTIVITY");
    }
    changes.title = body.title.trim();
  } else if (!partial) {
    throw new AppError("title is required.", 400, "INVALID_ACTIVITY");
  }
  if (Object.hasOwn(body, "notes")) {
    if (typeof body.notes !== "string" || body.notes.length > NOTES_MAX) {
      throw new AppError(`notes must be a string of at most ${NOTES_MAX} characters.`, 400, "INVALID_ACTIVITY");
    }
    changes.notes = body.notes.trim();
  }
  if (Object.hasOwn(body, "status")) {
    if (!STATUSES.includes(body.status)) {
      throw new AppError(`status must be one of: ${STATUSES.join(", ")}.`, 400, "INVALID_ACTIVITY");
    }
    changes.status = body.status;
  }
  if (partial && Object.keys(changes).length === 0) {
    throw new AppError("Provide at least one activity field to update.", 400, "INVALID_ACTIVITY");
  }
  return changes;
}

function getStore(req, resolver) {
  const store = resolver(req);
  if (!store) throw new AppError("Activity storage is not available.", 503, "ACTIVITIES_UNAVAILABLE");
  return store;
}

export function createActivityRouter({
  authenticate = requireAuth,
  resolveStore = () => mongoActivityStore
} = {}) {
  const router = Router();
  router.use(authenticate);

  router.get("/", asyncHandler(async (req, res) => {
    const activities = await getStore(req, resolveStore).list({ userId: req.auth.userId, limit: 100 });
    res.status(200).json({ success: true, data: { activities: activities.map(activityView) } });
  }));

  router.post("/", asyncHandler(async (req, res) => {
    const store = getStore(req, resolveStore);
    const fields = validateFields(req.body);
    const activity = await store.create({ userId: req.auth.userId, ...fields, status: fields.status ?? "planned" });
    if (!activity) throw new AppError("Activity storage is not available.", 503, "ACTIVITIES_UNAVAILABLE");
    res.status(201).json({ success: true, data: { activity: activityView(activity) } });
  }));

  router.patch("/:id", asyncHandler(async (req, res) => {
    const activity = await getStore(req, resolveStore).update({
      userId: req.auth.userId,
      activityId: req.params.id,
      changes: validateFields(req.body, { partial: true })
    });
    if (!activity) throw new AppError("The activity was not found.", 404, "ACTIVITY_NOT_FOUND");
    res.status(200).json({ success: true, data: { activity: activityView(activity) } });
  }));

  router.delete("/:id", asyncHandler(async (req, res) => {
    if (!await getStore(req, resolveStore).delete({ userId: req.auth.userId, activityId: req.params.id })) {
      throw new AppError("The activity was not found.", 404, "ACTIVITY_NOT_FOUND");
    }
    res.status(200).json({ success: true, data: { deleted: true } });
  }));

  return router;
}

export default createActivityRouter();
