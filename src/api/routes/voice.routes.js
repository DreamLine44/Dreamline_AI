import { Router } from "express";
import { AppError } from "../../core/errors/AppError.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { requireAuth } from "../../auth/auth.middleware.js";

export function createVoiceRouter({
  authenticate = requireAuth,
  resolveService = (req) => req.app.locals.liveVoice
} = {}) {
  const router = Router();
  router.use(authenticate);
  const createSessionLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    message: "Too many live voice sessions have been started. Wait a few minutes and try again.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });

  router.get("/status", asyncHandler(async (req, res) => {
    if (req.auth?.role !== "admin") {
      throw new AppError("Not found.", 404, "NOT_FOUND");
    }
    const service = resolveService(req);
    res.status(200).json({
      success: true,
      data: service?.health
        ? await service.health()
        : { configured: service?.configured === true, available: false }
    });
  }));

  router.post("/session", createSessionLimit, asyncHandler(async (req, res) => {
    const service = resolveService(req);
    if (!service?.configured) {
      throw new AppError("Live voice is currently unavailable.", 503, "LIVE_VOICE_UNAVAILABLE");
    }
    const session = service.issueTicket(req.auth.userId, req.body?.language);
    if (!session) {
      throw new AppError("The live voice service is unavailable.", 503, "LIVE_VOICE_UNAVAILABLE");
    }
    res.status(201).json({ success: true, data: session });
  }));

  return router;
}

export default createVoiceRouter();
