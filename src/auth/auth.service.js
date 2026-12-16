import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { AppError } from "../core/errors/AppError.js";
import { signAccessToken } from "./auth.tokens.js";
import { mongoUserStore } from "./user.store.js";
import { Conversation } from "../database/models/Conversation.js";
import { ConversationMessage } from "../database/models/ConversationMessage.js";
import { Activity } from "../database/models/Activity.js";
import { LifeMemory } from "../database/models/LifeMemory.js";
import { ResearchTask } from "../database/models/ResearchTask.js";
import { AIUsage } from "../database/models/AIUsage.js";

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

export async function changePassword({ userId, currentPassword, newPassword }) {
  const user = await mongoUserStore.findByIdWithPassword(userId);
  if (!user || user.status !== "active") {
    throw new AppError("This account is not available.", 401, "ACCOUNT_UNAVAILABLE");
  }
  if (!await bcrypt.compare(currentPassword, user.passwordHash)) {
    throw new AppError("The current password is incorrect.", 401, "INVALID_CURRENT_PASSWORD");
  }
  if (currentPassword === newPassword) {
    throw new AppError("Choose a password different from the current password.", 400, "PASSWORD_UNCHANGED");
  }
  const passwordHash = await bcrypt.hash(newPassword, env.bcryptRounds);
  const updated = await mongoUserStore.updatePassword(userId, passwordHash);
  if (!updated) throw new AppError("This account is no longer available.", 404, "ACCOUNT_NOT_FOUND");
  return { revokedSessions: true };
}

export async function deleteAccount({ userId }) {
  if (!await mongoUserStore.findById(userId)) {
    throw new AppError("This account is not available.", 404, "ACCOUNT_NOT_FOUND");
  }
  for (const model of [
    ConversationMessage,
    Conversation,
    Activity,
    LifeMemory,
    ResearchTask,
    AIUsage
  ]) {
    await model.deleteMany({ userId });
  }
  if (!await mongoUserStore.deleteById(userId)) {
    throw new AppError("The account could not be deleted.", 500, "ACCOUNT_DELETE_FAILED");
  }
  return { deleted: true };
}
