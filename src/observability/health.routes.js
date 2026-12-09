import { Router } from "express";
import mongoose from "mongoose";
import { logger } from "../core/utils/logger.js";

const router = Router();

// Readiness asks the database directly instead of trusting Mongoose's cached connection state,
// which can lag behind a real recovery (or failure) by several seconds.
async function pingDatabase(timeoutMs = 5000) {
  const db = mongoose.connection.db;
  if (!db) {
    logger.warn("mongodb_readiness_ping_unavailable", { readyState: mongoose.connection.readyState });
    return false;
  }

  let timer;
  try {
    await Promise.race([
      db.command({ ping: 1 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("MongoDB readiness ping timed out.");
          error.name = "MongoReadinessTimeoutError";
          reject(error);
        }, timeoutMs);
      })
    ]);
    return true;
  } catch (error) {
    logger.warn("mongodb_readiness_ping_failed", {
      errorName: error?.name,
      errorCode: error?.code,
      readyState: mongoose.connection.readyState
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

router.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    data: { status: "alive", service: "universal-ai-api", timestamp: new Date().toISOString() }
  });
});

router.get("/ready", async (req, res) => {
  const databaseReady = await pingDatabase();
  res.status(databaseReady ? 200 : 503).json({
    success: databaseReady,
    data: {
      status: databaseReady ? "ready" : "not_ready",
      dependencies: { mongodb: databaseReady ? "connected" : "disconnected" }
    }
  });
});

export default router;
