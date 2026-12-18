import express from "express";
import helmet from "helmet";
import cors from "cors";
import compression from "compression";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./config/env.js";
import apiRoutes from "./api/routes/index.js";
import { requestContext } from "./core/middleware/requestContext.js";
import { requestLogger } from "./core/middleware/requestLogger.js";
import { createRateLimiter } from "./core/middleware/rateLimit.js";
import { notFound } from "./core/middleware/notFound.js";
import { errorHandler } from "./core/middleware/errorHandler.js";

export function createApp() {
  const app = express();
  const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const publicDir = join(projectRoot, "public");
  const reactBuildDir = join(publicDir, "react");

  app.disable("x-powered-by");
  // Only trust forwarded headers when TRUST_PROXY says how many proxies sit in front of the app.
  if (env.trustProxy) app.set("trust proxy", env.trustProxy);

  app.use(requestContext);
  app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: env.isProduction
          ? ["'self'", "https:", "wss:"]
          : ["'self'", "http:", "https:", "ws:", "wss:"],
        workerSrc: ["'self'", "blob:"],
        mediaSrc: ["'self'", "blob:", "data:"]
      }
    },
    hsts: env.isProduction ? undefined : false
  }));
  app.use((req, res, next) => {
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(self), accelerometer=(self), gyroscope=(self)");
    next();
  });
  app.use(cors({
    origin: [...env.clientOrigins],
    credentials: true,
    exposedHeaders: [
      "X-Project-Files-Reviewed",
      "X-Project-Files-Changed",
      "X-Project-Findings",
      "X-Project-Files-Skipped"
    ]
  }));
  app.use(requestLogger);
  app.use(compression());

  // API_RATE_LIMIT_MAX=0 disables the general application request limiter. Provider
  // availability and provider/account quotas are handled by model routing.
  if (env.apiRateLimitMax > 0) {
    app.use(`${env.apiPrefix}/`, createRateLimiter({
      windowMs: env.apiRateLimitWindowMs,
      limit: env.apiRateLimitMax
    }));
  }

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "1mb" }));

  app.use(express.static(reactBuildDir, {
    index: "index.html",
    fallthrough: true
  }));
  app.use(express.static(publicDir, {
    index: "index.html",
    fallthrough: true
  }));
  app.use(env.apiPrefix, apiRoutes);
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
