import { createHash } from "node:crypto";
import mongoose from "mongoose";
import rateLimit from "express-rate-limit";
import { AppError } from "../errors/AppError.js";

const COLLECTION_NAME = "http_rate_limits";

function unavailable() {
  return new AppError(
    "Shared rate-limit storage is temporarily unavailable; the request was not processed.",
    503,
    "RATE_LIMIT_STORE_UNAVAILABLE"
  );
}

export class MongoRateLimitStore {
  constructor({ connection = mongoose.connection, namespace }) {
    this.connection = connection;
    this.namespace = namespace;
    this.windowMs = 60_000;
    this.indexPromises = new WeakMap();
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async #collection() {
    const database = this.connection?.db;
    if (!database) throw unavailable();
    let index = this.indexPromises.get(database);
    if (!index) {
      index = database.collection(COLLECTION_NAME).createIndex(
        { expiresAt: 1 },
        { name: "http_rate_limit_ttl", expireAfterSeconds: 0 }
      ).catch((error) => {
        this.indexPromises.delete(database);
        throw unavailable();
      });
      this.indexPromises.set(database, index);
    }
    await index;
    return database.collection(COLLECTION_NAME);
  }

  #id(key) {
    return createHash("sha256").update(`${this.namespace}:${key}`).digest("hex");
  }

  async increment(key) {
    const now = new Date();
    const resetTime = new Date(now.getTime() + this.windowMs);
    const expired = { $lte: [{ $ifNull: ["$expiresAt", new Date(0)] }, now] };
    const collection = await this.#collection();
    const filter = { _id: this.#id(key) };
    const update = [{
      $set: {
        hits: { $cond: [expired, 1, { $add: [{ $ifNull: ["$hits", 0] }, 1] }] },
        expiresAt: { $cond: [expired, resetTime, "$expiresAt"] }
      }
    }];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await collection.findOneAndUpdate(
          filter,
          update,
          { upsert: true, returnDocument: "after", includeResultMetadata: false }
        );
        const document = result?.value ?? result;
        if (document && Number.isInteger(document.hits)) {
          return { totalHits: document.hits, resetTime: document.expiresAt };
        }
      } catch (error) {
        if (error?.code === 11000 && attempt === 0) continue;
        if (error?.isOperational) throw error;
        throw unavailable();
      }
    }
    throw unavailable();
  }

  async decrement(key) {
    const collection = await this.#collection();
    try {
      await collection.updateOne(
        { _id: this.#id(key), expiresAt: { $gt: new Date() }, hits: { $gt: 0 } },
        { $inc: { hits: -1 } }
      );
    } catch {
      throw unavailable();
    }
  }

  async resetKey(key) {
    const collection = await this.#collection();
    try {
      await collection.deleteOne({ _id: this.#id(key) });
    } catch {
      throw unavailable();
    }
  }
}

// Rate limiter whose rejections use the standard API error envelope.
export function createRateLimiter({
  windowMs,
  limit,
  message = "Too many requests. Please try again later.",
  skipSuccessfulRequests = false,
  keyGenerator,
  store
}) {
  const namespace = createHash("sha256").update(JSON.stringify({
    windowMs,
    limit,
    message,
    skipSuccessfulRequests,
    keyGenerator: keyGenerator?.toString() ?? "default-ip"
  })).digest("hex");
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    ...(store ? { store } : process.env.NODE_ENV === "production" ? { store: new MongoRateLimitStore({ namespace }) } : {}),
    ...(keyGenerator ? { keyGenerator } : {}),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (req, res, next) => next(new AppError(message, 429, "RATE_LIMITED"))
  });
}
