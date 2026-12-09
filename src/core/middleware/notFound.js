import { AppError } from "../errors/AppError.js";

export function notFound(req, res, next) {
  // Path only: the query string can carry tokens and must not be echoed back.
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl.split("?")[0]}`, 404, "ROUTE_NOT_FOUND"));
}
