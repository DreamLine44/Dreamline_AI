import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { AppError } from "../core/errors/AppError.js";

const ISSUER = "universal-ai";
const AUDIENCE = "universal-ai-client";
const ALGORITHM = "HS256";

function requireSecret(config) {
  if (!config.jwtAccessSecret) {
    throw new AppError("Authentication is not configured.", 503, "AUTH_NOT_CONFIGURED");
  }
  return config.jwtAccessSecret;
}

export function signAccessToken(user, config = env) {
  return jwt.sign(
    { sub: String(user.id), role: user.role, tv: user.tokenVersion ?? 0 },
    requireSecret(config),
    { algorithm: ALGORITHM, expiresIn: config.jwtAccessExpiresIn, issuer: ISSUER, audience: AUDIENCE }
  );
}

// Throws jsonwebtoken errors for bad tokens; throws AppError 503 if auth is not configured.
export function verifyAccessToken(token, config = env) {
  return jwt.verify(token, requireSecret(config), {
    algorithms: [ALGORITHM],
    issuer: ISSUER,
    audience: AUDIENCE
  });
}
