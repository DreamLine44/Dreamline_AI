import { Router } from "express";
import { env } from "../config/env.js";
import { createRateLimiter } from "../core/middleware/rateLimit.js";
import { login, me, register, removeAccount, updatePassword } from "./auth.controller.js";
import { requireAuth } from "./auth.middleware.js";

const router = Router();

const loginMessage = "Too many login attempts. Please try again later.";

// Guessing passwords for ONE account: limited per IP + email, so many users behind one shared
// IP (common on mobile networks) cannot lock each other out. Only failed attempts count.
const loginAccountLimiter = createRateLimiter({
  windowMs: env.authLoginWindowMs,
  limit: env.authLoginMax,
  skipSuccessfulRequests: true,
  message: loginMessage,
  keyGenerator: (req) => `${req.ip}|${typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : ""}`
});

// Trying MANY accounts from one IP (credential stuffing): a looser per-IP ceiling on failures.
const loginIpLimiter = createRateLimiter({
  windowMs: env.authLoginWindowMs,
  limit: env.authLoginIpMax,
  skipSuccessfulRequests: true,
  message: loginMessage
});

const registerLimiter = createRateLimiter({
  windowMs: env.authRegisterWindowMs,
  limit: env.authRegisterMax,
  message: "Too many sign-up attempts. Please try again later."
});

router.post("/register", registerLimiter, register);
router.post("/login", loginIpLimiter, loginAccountLimiter, login);
router.get("/me", requireAuth, me);
router.post("/password", requireAuth, updatePassword);
router.delete("/account", requireAuth, removeAccount);

export default router;
