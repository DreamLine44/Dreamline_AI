import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { AppError } from "../core/errors/AppError.js";

const COLLECTION_NAME = "location_provider_quotas";
const TTL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_PROVIDER_INTERVAL_MS = 1000;

function getBudget(provider, operation, config) {
  if (provider === "geoapify") {
    return { period: "day", group: "all", limit: config.geoapifyDailyRequestLimit };
  }
  if (provider === "locationiq") {
    return { period: "day", group: "all", limit: config.locationIqDailyRequestLimit };
  }
  if (provider === "tomtom" && operation === "nearby") {
    return { period: "month", group: "nearby", limit: config.tomtomNearbyMonthlyRequestLimit };
  }
  if (provider === "tomtom" && operation === "reverse") {
    return { period: "month", group: "reverse", limit: config.tomtomReverseMonthlyRequestLimit };
  }
  if (provider === "google_places" && operation === "nearby") {
    return { period: "month", group: "nearby", limit: config.googlePlacesMonthlyRequestLimit };
  }
  if (provider === "openstreetmap" && ["reverse", "nearby"].includes(operation)) {
    return { period: "day", group: "reverse", limit: config.nominatimDailyRequestLimit };
  }
  throw new AppError("The location provider quota policy is not configured.", 503, "LOCATION_QUOTA_POLICY_UNAVAILABLE");
}

function periodWindow(period, now) {
  const start = period === "hour"
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()))
    : period === "day"
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = period === "hour"
    ? new Date(start.getTime() + 60 * 60 * 1000)
    : period === "day"
      ? new Date(start.getTime() + 24 * 60 * 60 * 1000)
      : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return {
    key: start.toISOString().slice(0, period === "hour" ? 13 : period === "day" ? 10 : 7),
    endsAt: end
  };
}

export class MongoLocationProviderQuota {
  constructor({
    connection = mongoose.connection,
    config = {},
    minProviderIntervalMs = DEFAULT_MIN_PROVIDER_INTERVAL_MS,
    now = () => new Date()
  } = {}) {
    this.connection = connection;
    this.config = config;
    this.minProviderIntervalMs = minProviderIntervalMs;
    this.now = now;
    this.indexPromises = new WeakMap();
  }

  async #getCollection() {
    const database = this.connection?.db;
    if (!database) {
      throw new AppError("The shared location quota database is unavailable.", 503, "LOCATION_QUOTA_STORE_UNAVAILABLE");
    }

    let indexPromise = this.indexPromises.get(database);
    if (!indexPromise) {
      const collection = database.collection(COLLECTION_NAME);
      indexPromise = collection.createIndex(
        { expiresAt: 1 },
        { name: "location_provider_quota_ttl", expireAfterSeconds: 0, maxTimeMS: 3000, timeoutMS: 5000 }
      ).catch((error) => {
        this.indexPromises.delete(database);
        throw new AppError(
          "The shared location quota index could not be verified; provider requests are blocked.",
          503,
          "LOCATION_QUOTA_STORE_UNAVAILABLE"
        );
      });
      this.indexPromises.set(database, indexPromise);
    }
    await indexPromise;
    return database.collection(COLLECTION_NAME);
  }

  async initialize() {
    await this.#getCollection();
  }

  async consume({ provider, operation }) {
    const budget = getBudget(provider, operation, this.config);
    if (!Number.isInteger(budget.limit) || budget.limit <= 0) {
      throw new AppError(`${provider} requests are disabled by the shared quota policy.`, 503, "LOCATION_PROVIDER_QUOTA_DISABLED");
    }
    const { key: periodKey, endsAt } = periodWindow(budget.period, this.now());
    const collection = await this.#getCollection();
    const now = this.now();
    const rateId = `${provider}:rate`;

    try {
      await collection.updateOne(
        { _id: rateId },
        {
          $setOnInsert: {
            nextAllowedAt: new Date(0)
          }
        },
        { upsert: true, maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch (error) {
      if (error?.code !== 11000) {
        throw new AppError(
          "The shared location quota could not be verified; provider requests are blocked.",
          503,
          "LOCATION_QUOTA_STORE_UNAVAILABLE"
        );
      }

    }

    let result;
    try {
      result = await collection.updateOne(
        {
          _id: rateId,
          nextAllowedAt: { $lte: now }
        },
        {
          $set: {
            nextAllowedAt: new Date(now.getTime() + this.minProviderIntervalMs),
            expiresAt: new Date(now.getTime() + TTL_GRACE_MS)
          }
        },
        { maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch {
      throw new AppError(
        "The shared location quota could not be verified; provider requests are blocked.",
        503,
        "LOCATION_QUOTA_STORE_UNAVAILABLE"
      );
    }
    if (result.matchedCount === 0) {
      const error = new AppError(
        `${provider} is at DreamLine's shared request-rate limit.`,
        429,
        "LOCATION_PROVIDER_RATE_LIMITED"
      );
      error.cooldownUntil = now.getTime() + this.minProviderIntervalMs;
      throw error;
    }

    const id = `${provider}:${budget.group}:${periodKey}`;
    try {
      await collection.updateOne(
        { _id: id },
        {
          $setOnInsert: {
            used: 0,
            provider,
            group: budget.group,
            period: periodKey,
            expiresAt: new Date(endsAt.getTime() + TTL_GRACE_MS)
          }
        },
        { upsert: true, maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch (error) {
      if (error?.code !== 11000) {
        throw new AppError(
          "The shared location quota could not be verified; provider requests are blocked.",
          503,
          "LOCATION_QUOTA_STORE_UNAVAILABLE"
        );
      }
    }

    try {
      result = await collection.updateOne(
        { _id: id, used: { $lt: budget.limit } },
        { $inc: { used: 1 } },
        { maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch {
      throw new AppError(
        "The shared location quota could not be verified; provider requests are blocked.",
        503,
        "LOCATION_QUOTA_STORE_UNAVAILABLE"
      );
    }
    if (result.matchedCount === 0) {
      const error = new AppError(
        `${provider} reached DreamLine's shared request cap for this ${budget.period}.`,
        429,
        "LOCATION_PROVIDER_QUOTA_EXHAUSTED"
      );
      error.cooldownUntil = endsAt.getTime();
      throw error;
    }
  }

  async consumeUserHourly({ userId, provider, limit }) {
    if (
      (typeof userId !== "string" && typeof userId !== "number") ||
      !String(userId) ||
      typeof provider !== "string" ||
      !Number.isInteger(limit) || limit < 1
    ) {
      throw new AppError("The location request limit could not be applied.", 500, "LOCATION_RATE_LIMIT_POLICY_INVALID");
    }

    const now = this.now();
    const { key: periodKey, endsAt } = periodWindow("hour", now);
    const userKey = createHash("sha256").update(String(userId)).digest("hex");
    const id = `user-hourly:${provider}:${userKey}:${periodKey}`;
    const collection = await this.#getCollection();
    try {
      await collection.updateOne(
        { _id: id },
        {
          $setOnInsert: {
            used: 0,
            provider,
            group: "user-hourly",
            period: periodKey,
            expiresAt: new Date(endsAt.getTime() + TTL_GRACE_MS)
          }
        },
        { upsert: true, maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch (error) {
      if (error?.code !== 11000) {
        throw new AppError(
          "The shared location rate limit could not be verified; location requests are blocked.",
          503,
          "LOCATION_QUOTA_STORE_UNAVAILABLE"
        );
      }
    }

    let result;
    try {
      result = await collection.updateOne(
        { _id: id, used: { $lt: limit } },
        { $inc: { used: 1 } },
        { maxTimeMS: 3000, timeoutMS: 5000 }
      );
    } catch {
      throw new AppError(
        "The shared location rate limit could not be verified; location requests are blocked.",
        503,
        "LOCATION_QUOTA_STORE_UNAVAILABLE"
      );
    }
    if (result.matchedCount === 0) {
      const error = new AppError(
        `Location lookups through ${provider} are limited to ${limit} per hour.`,
        429,
        "LOCATION_USER_RATE_LIMITED"
      );
      error.cooldownUntil = endsAt.getTime();
      throw error;
    }
  }
}
