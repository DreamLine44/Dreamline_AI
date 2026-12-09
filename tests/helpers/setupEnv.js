// Import this FIRST in every test file. It gives tests a safe, isolated configuration
// regardless of what a developer has in their own .env file.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function deriveIntegrationTestUri(uri) {
  try {
    const url = new URL(uri);
    if (!["mongodb:", "mongodb+srv:"].includes(url.protocol)) return uri;
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, "").split("/")[0] || "dreamline");
    if (/test/i.test(database)) return uri;
    url.pathname = "/dreamline_integration_test";
    return url.href;
  } catch {
    return uri;
  }
}

export function withMongoDatabase(uri, databaseName) {
  if (!uri || !databaseName || databaseName.length > 38 || !/^[A-Za-z0-9_-]+$/.test(databaseName)) return uri;
  try {
    const url = new URL(uri);
    if (!["mongodb:", "mongodb+srv:"].includes(url.protocol)) return uri;
    url.pathname = `/${databaseName}`;
    return url.href;
  } catch {
    return uri;
  }
}

for (const file of [
  resolve(process.cwd(), ".env.development.local"),
  resolve(process.cwd(), ".env.local"),
  resolve(process.cwd(), ".env")
]) {
  if (!existsSync(file)) continue;
  try {
    const parsed = {};
    for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
      const match = /^\s*(MONGODB_TEST_URI|MONGODB_URI)\s*=(.*)\s*$/.exec(line);
      if (!match) continue;
      const value = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
      if (value) parsed[match[1]] = value;
    }
    if (!process.env.MONGODB_TEST_URI?.trim() && parsed.MONGODB_TEST_URI) {
      process.env.MONGODB_TEST_URI = parsed.MONGODB_TEST_URI;
    }
    if (!process.env.MONGODB_TEST_URI?.trim() && !process.env.MONGODB_URI?.trim() && parsed.MONGODB_URI) {
      process.env.MONGODB_URI = parsed.MONGODB_URI;
      process.env.MONGODB_TEST_URI = deriveIntegrationTestUri(parsed.MONGODB_URI);
    }
  } catch {
    // Test URI loading is optional; leave the suite skipped on unreadable env files.
  }
  if (process.env.MONGODB_TEST_URI?.trim()) break;
}

process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "error";
process.env.BCRYPT_ROUNDS = "4";
process.env.JWT_ACCESS_SECRET = `test-${randomBytes(32).toString("base64url")}`;
process.env.AUTH_REGISTER_MAX ??= "1000";
process.env.AUTH_LOGIN_MAX ??= "1000";
process.env.API_RATE_LIMIT_MAX ??= "100000";

// Tests must never pick up a developer's real provider credentials or models file.
for (const name of [
  "GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "UNOROUTER_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "OLLAMA_API_KEY",
  "TAVILY_API_KEY", "EXA_API_KEY", "BRAVE_SEARCH_API_KEY", "OPENWEATHER_API_KEY", "FIRECRAWL_API_KEY",
  "GROQ_BASE_URL", "GEMINI_BASE_URL", "OPENROUTER_BASE_URL", "UNOROUTER_BASE_URL", "CLOUDFLARE_BASE_URL", "CLOUDFLARE_AI_GATEWAY_ID",
  "AI_MODELS_CONFIG_PATH", "AI_REQUEST_TIMEOUT_MS", "AI_STREAM_IDLE_TIMEOUT_MS", "AI_DISCOVER_ON_START"
]) {
  delete process.env[name];
}
