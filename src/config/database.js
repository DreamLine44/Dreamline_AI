import mongoose from "mongoose";
import { env } from "./env.js";
import { logger } from "../core/utils/logger.js";

let connectionDiagnosticsInstalled = false;

function installConnectionDiagnostics() {
  if (connectionDiagnosticsInstalled) return;
  connectionDiagnosticsInstalled = true;
  mongoose.connection.on("disconnected", () => logger.warn("MongoDB disconnected"));
  mongoose.connection.on("reconnected", () => logger.info("MongoDB reconnected"));
  mongoose.connection.on("error", (error) => logger.warn("MongoDB connection error", {
    errorName: error?.name,
    errorCode: error?.code
  }));
}

export async function connectDatabase() {
  if (!env.mongoUri) {
    throw new Error("MONGODB_URI is not configured. Add it to your .env file.");
  }

  mongoose.set("strictQuery", true);
  installConnectionDiagnostics();
  // Give Atlas replica-set elections a short recovery window, but keep outages bounded.
  mongoose.set("bufferCommands", false);
  await mongoose.connect(env.mongoUri, {
    serverSelectionTimeoutMS: env.mongoServerSelectionTimeoutMs
  });

  logger.info("MongoDB connected");
}

export async function disconnectDatabase() {
  await mongoose.disconnect();
}
