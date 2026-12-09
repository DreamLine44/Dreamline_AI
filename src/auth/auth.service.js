import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { AppError } from "../core/errors/AppError.js";
import { signAccessToken } from "./auth.tokens.js";
import { mongoUserStore } from "./user.store.js";

export function publicUser(user) {
  return {
    id: String(user.id),
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    createdAt: user.createdAt
  };
}

export function createAuthService({ store, config = env, hasher = bcrypt }) {
  // A real bcrypt hash that no password matches. Comparing against it when the account
  // does not exist keeps login timing the same for known and unknown emails.
  // Started immediately so even the first unknown-email login pays no extra hashing cost.
  const dummyHash = hasher.hash("universal-ai-timing-equalizer", config.bcryptRounds);
  dummyHash.catch(() => {});

  async function registerUser(input) {
    const passwordHash = await hasher.hash(input.password, config.bcryptRounds);

    let user;
    try {
      user = await store.create({ email: input.email, displayName: input.displayName, passwordHash });
    } catch (error) {
      // The unique index is the single source of truth, so concurrent sign-ups cannot both succeed.
      if (error?.code === 11000) {
        throw new AppError("An account with this email already exists.", 409, "EMAIL_ALREADY_EXISTS");
      }
      throw error;
    }

    return { user: publicUser(user), accessToken: signAccessToken(user, config) };
  }

  async function loginUser(input) {
    const user = await store.findByEmailWithPassword(input.email);
    const passwordMatches = await hasher.compare(input.password, user?.passwordHash ?? (await dummyHash));

    if (!user || user.status !== "active" || !passwordMatches) {
      throw new AppError("Email or password is incorrect.", 401, "INVALID_CREDENTIALS");
    }

    return { user: publicUser(user), accessToken: signAccessToken(user, config) };
  }

  return { registerUser, loginUser };
}

export const authService = createAuthService({ store: mongoUserStore });
export const { registerUser, loginUser } = authService;
