import rateLimit from "express-rate-limit";
import { AppError } from "../errors/AppError.js";

// Rate limiter whose rejections use the standard API error envelope.
export function createRateLimiter({
  windowMs,
  limit,
  message = "Too many requests. Please try again later.",
  skipSuccessfulRequests = false,
  keyGenerator
}) {
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    ...(keyGenerator ? { keyGenerator } : {}),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (req, res, next) => next(new AppError(message, 429, "RATE_LIMITED"))
  });
}
