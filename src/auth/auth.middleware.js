import { env } from "../config/env.js";
import { AppError } from "../core/errors/AppError.js";
import { verifyAccessToken } from "./auth.tokens.js";
import { mongoUserStore } from "./user.store.js";

// Verifies the access token, then loads the account so that disabled accounts are rejected
// immediately and the role always comes from the database, never from the token.
export function createRequireAuth({ loadUser, config = env }) {
  return async function requireAuth(req, res, next) {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
    if (!match) {
      return next(new AppError("Authentication is required.", 401, "AUTH_REQUIRED"));
    }

    let payload;
    try {
      payload = verifyAccessToken(match[1], config);
    } catch (error) {
      if (error instanceof AppError) return next(error);
      return next(new AppError("Your access token is invalid or expired.", 401, "INVALID_ACCESS_TOKEN"));
    }

    try {
      const user = await loadUser(payload.sub);
      if (!user || user.status !== "active") {
        return next(new AppError("This account is not available.", 401, "ACCOUNT_UNAVAILABLE"));
      }
      const tokenVersion = payload.tv ?? 0;
      if ((user.tokenVersion ?? 0) !== tokenVersion) {
        return next(new AppError("This session is no longer valid. Sign in again.", 401, "SESSION_REVOKED"));
      }
      req.user = user;
      req.auth = { userId: String(user.id), role: user.role };
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export const requireAuth = createRequireAuth({ loadUser: (id) => mongoUserStore.findById(id) });
