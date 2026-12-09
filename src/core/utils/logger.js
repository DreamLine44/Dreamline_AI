import { env } from "../../config/env.js";

const levels = { error: 0, warn: 1, info: 2, debug: 3 };
const configuredLevel = levels[env.logLevel] ?? levels.info;

function write(level, message, metadata = {}) {
  if (levels[level] > configuredLevel) return;

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...metadata
  };

  const output = JSON.stringify(entry);
  if (level === "error") console.error(output);
  else if (level === "warn") console.warn(output);
  else console.log(output);
}

export const logger = Object.freeze({
  error: (message, metadata) => write("error", message, metadata),
  warn: (message, metadata) => write("warn", message, metadata),
  info: (message, metadata) => write("info", message, metadata),
  debug: (message, metadata) => write("debug", message, metadata)
});
