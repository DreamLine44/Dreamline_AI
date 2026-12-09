import { logger } from "../utils/logger.js";

// One structured log line per finished request. The query string is deliberately
// not logged because it can contain tokens or other sensitive values.
export function requestLogger(req, res, next) {
  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e5) / 10;
    const level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
    logger[level]("http_request", {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      durationMs,
      userId: req.auth?.userId,
      ip: req.ip
    });
  });

  next();
}
