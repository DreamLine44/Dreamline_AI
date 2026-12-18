import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const nodeEnvForFiles = process.env.NODE_ENV?.trim() || "development";
for (const file of [
  resolve(process.cwd(), `.env.${nodeEnvForFiles}.local`),
  resolve(process.cwd(), ".env.local"),
  resolve(process.cwd(), ".env")
]) {
  if (existsSync(file)) dotenv.config({ path: file, override: false });
}

const NODE_ENVS = ["development", "test", "production"];
const LOG_LEVELS = ["error", "warn", "info", "debug"];

function readString(name, fallback = "") {
  return process.env[name]?.trim() || fallback;
}

function readInt(name, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw)) throw new Error(`${name} must be a whole number.`);
  const value = Number(raw);
  if (value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}.`);
  return value;
}

function readBoolean(name, fallback = false) {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be true or false.`);
}

function readHttpsBaseUrl(name, fallback, allowedHosts) {
  const raw = readString(name, fallback);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid HTTPS base URL.`);
  }
  if (
    url.protocol !== "https:" ||
    !allowedHosts.includes(url.hostname.toLowerCase()) ||
    url.username || url.password || url.search || url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error(`${name} must use HTTPS and one of the approved provider hosts.`);
  }
  return url.origin;
}

function parseOrigins(value, { isProduction }) {
  const origins = value.split(",").map((origin) => origin.trim()).filter(Boolean);
  if (!origins.length) throw new Error("CLIENT_ORIGIN must contain at least one origin.");
  for (const origin of origins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CLIENT_ORIGIN contains an invalid origin: "${origin}". Wildcards are not allowed.`);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(`CLIENT_ORIGIN entries must be bare origins like https://app.example.com (got "${origin}").`);
    }
    if (isProduction && parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]" && parsed.hostname !== "::1") {
      throw new Error("CLIENT_ORIGIN must use https in production.");
    }
  }
  return origins;
}

function validateApiPrefix(value) {
  if (!/^\/[A-Za-z0-9/_-]*\/?$/.test(value) || value.includes("//")) {
    throw new Error("API_PREFIX must start with / and contain only URL path characters.");
  }
  return value === "/" ? "" : value.replace(/\/+$/, "");
}

function validateLiveVoiceServiceUrl(value, { isProduction }) {
  if (!value) return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("LIVE_VOICE_SERVICE_URL must be a valid WebSocket URL.");
  }
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    !url.hostname ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new Error("LIVE_VOICE_SERVICE_URL must be a ws:// or wss:// endpoint without credentials or query parameters.");
  }
  if (
    isProduction &&
    url.protocol === "ws:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())
  ) {
    throw new Error("LIVE_VOICE_SERVICE_URL must use wss:// for remote production voice services.");
  }
  return url.toString().replace(/\/$/, "");
}

function validateLiveVoiceServiceToken(value, serviceUrl) {
  const token = value.trim();
  if (token && token.length < 32) {
    throw new Error("LIVE_VOICE_SERVICE_TOKEN must be at least 32 characters.");
  }
  if (serviceUrl) {
    const hostname = new URL(serviceUrl).hostname.toLowerCase();
    const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
    if (!local && !token) {
      throw new Error("LIVE_VOICE_SERVICE_TOKEN is required for a remote live voice service.");
    }
  }
  return token;
}

function validateJwtExpiresIn(value) {
  if (!/^([1-9]\d*)(ms|s|m|h|d|w|y)$/.test(value)) {
    throw new Error("JWT_ACCESS_EXPIRES_IN must be a positive duration such as 15m or 1h.");
  }
  return value;
}

const PLACEHOLDER_SECRET = /replace[_-]?with|change[_-]?me|your[_-]?secret|example|password|secret[_-]?here/i;

function assertStrongSecret(secret) {
  if (secret.length < 32) throw new Error("JWT_ACCESS_SECRET must be at least 32 characters.");
  if (PLACEHOLDER_SECRET.test(secret)) {
    throw new Error("JWT_ACCESS_SECRET looks like a placeholder. Generate a real one (see .env.example).");
  }
  if (new Set(secret).size < 12) {
    throw new Error("JWT_ACCESS_SECRET is too repetitive. Generate a random secret (see .env.example).");
  }
}

const nodeEnv = readString("NODE_ENV", "development");
if (!NODE_ENVS.includes(nodeEnv)) {
  throw new Error(`NODE_ENV must be one of: ${NODE_ENVS.join(", ")}.`);
}
const isProduction = nodeEnv === "production";

for (const key of isProduction ? ["MONGODB_URI", "JWT_ACCESS_SECRET", "CLIENT_ORIGIN", "TRUST_PROXY"] : []) {
  if (!readString(key)) throw new Error(`Missing required environment variable: ${key}`);
}

const jwtSecret = readString("JWT_ACCESS_SECRET");
if (jwtSecret) assertStrongSecret(jwtSecret);

const googlePlacesEnabled = readBoolean("GOOGLE_PLACES_ENABLED");
const googlePlacesApiKey = readString("GOOGLE_PLACES_API_KEY");
if (googlePlacesEnabled && !googlePlacesApiKey) {
  throw new Error("GOOGLE_PLACES_API_KEY is required when GOOGLE_PLACES_ENABLED=true.");
}
const geoapifyApiKey = readString("GEOAPIFY_API_KEY");
const locationIqApiKey = readString("LOCATIONIQ_API_KEY");
const locationIqNearbyEnabled = readBoolean("LOCATIONIQ_NEARBY_ENABLED");
if (locationIqNearbyEnabled && !locationIqApiKey) {
  throw new Error("LOCATIONIQ_API_KEY is required when LOCATIONIQ_NEARBY_ENABLED=true.");
}
const tomtomApiKey = readString("TOMTOM_API_KEY");
const geoapifyDailyRequestLimit = readInt("GEOAPIFY_DAILY_REQUEST_LIMIT", 1000, { min: 0, max: 1000000 });
const locationIqDailyRequestLimit = readInt("LOCATIONIQ_DAILY_REQUEST_LIMIT", 2000, { min: 0, max: 1000000 });
const tomtomNearbyMonthlyRequestLimit = readInt("TOMTOM_NEARBY_MONTHLY_REQUEST_LIMIT", 1000, { min: 0, max: 1000000 });
const tomtomReverseMonthlyRequestLimit = readInt("TOMTOM_REVERSE_MONTHLY_REQUEST_LIMIT", 8000, { min: 0, max: 1000000 });
const googlePlacesMonthlyRequestLimit = readInt("GOOGLE_PLACES_MONTHLY_REQUEST_LIMIT", 0, { min: 0, max: 1000000 });
const nominatimFallbackEnabled = readBoolean("NOMINATIM_FALLBACK_ENABLED", true);
const nominatimDailyRequestLimit = readInt("NOMINATIM_DAILY_REQUEST_LIMIT", 500, { min: 0, max: 1000000 });
if (geoapifyApiKey && !geoapifyDailyRequestLimit) {
  throw new Error("GEOAPIFY_DAILY_REQUEST_LIMIT must be greater than zero when GEOAPIFY_API_KEY is configured.");
}
if (locationIqApiKey && !locationIqDailyRequestLimit) {
  throw new Error("LOCATIONIQ_DAILY_REQUEST_LIMIT must be greater than zero when LOCATIONIQ_API_KEY is configured.");
}
if (tomtomApiKey && (!tomtomNearbyMonthlyRequestLimit || !tomtomReverseMonthlyRequestLimit)) {
  throw new Error("TomTom monthly request limits must be greater than zero when TOMTOM_API_KEY is configured.");
}
if (googlePlacesEnabled && !googlePlacesMonthlyRequestLimit) {
  throw new Error("GOOGLE_PLACES_MONTHLY_REQUEST_LIMIT must be greater than zero when GOOGLE_PLACES_ENABLED=true.");
}
if (nominatimFallbackEnabled && !nominatimDailyRequestLimit) {
  throw new Error("NOMINATIM_DAILY_REQUEST_LIMIT must be greater than zero when NOMINATIM_FALLBACK_ENABLED=true.");
}
const locationTimeoutMs = readInt("LOCATION_TIMEOUT_MS", 5000, { min: 1000, max: 30000 });
const locationCacheTtlSeconds = readInt("LOCATION_CACHE_TTL_SECONDS", 60, { min: 0, max: 3600 });
const defaultNearbyRadiusMeters = readInt("DEFAULT_NEARBY_RADIUS_METERS", 1000, { min: 500, max: 5000 });
if (![500, 1000, 2000, 5000].includes(defaultNearbyRadiusMeters)) {
  throw new Error("DEFAULT_NEARBY_RADIUS_METERS must be one of 500, 1000, 2000, or 5000.");
}
const openWeatherEnabled = readBoolean("OPENWEATHER_ENABLED");
const openWeatherApiKey = readString("OPENWEATHER_API_KEY");
if (openWeatherEnabled && !openWeatherApiKey) {
  throw new Error("OPENWEATHER_API_KEY is required when OPENWEATHER_ENABLED=true.");
}

const logLevel = readString("LOG_LEVEL", nodeEnv === "test" ? "error" : "info");
if (!LOG_LEVELS.includes(logLevel)) {
  throw new Error(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}.`);
}

const clientOrigin = readString("CLIENT_ORIGIN", "http://localhost:5173");
const trustProxyHops = readInt("TRUST_PROXY", 0, { min: 0, max: 10 });
const apiPrefix = validateApiPrefix(readString("API_PREFIX", "/api/v1"));
const jwtAccessExpiresIn = validateJwtExpiresIn(readString("JWT_ACCESS_EXPIRES_IN", "15m"));
const liveVoiceServiceUrl = validateLiveVoiceServiceUrl(readString("LIVE_VOICE_SERVICE_URL"), { isProduction });

export const env = Object.freeze({
  nodeEnv,
  isProduction,
  port: readInt("PORT", 5000, { min: 1, max: 65535 }),
  apiPrefix,
  clientOrigin,
  clientOrigins: Object.freeze(parseOrigins(clientOrigin, { isProduction })),
  trustProxy: trustProxyHops > 0 ? trustProxyHops : false,
  mongoUri: readString("MONGODB_URI"),
  mongoServerSelectionTimeoutMs: readInt("MONGODB_SERVER_SELECTION_TIMEOUT_MS", 15000, { min: 1000, max: 60000 }),
  liveVoiceServiceUrl,
  liveVoiceServiceToken: validateLiveVoiceServiceToken(readString("LIVE_VOICE_SERVICE_TOKEN"), liveVoiceServiceUrl),
  cloudinaryCloudName: readString("CLOUDINARY_CLOUD_NAME"),
  cloudinaryApiKey: readString("CLOUDINARY_API_KEY"),
  cloudinaryApiSecret: readString("CLOUDINARY_API_SECRET"),
  cloudinaryFolder: readString("CLOUDINARY_FOLDER", "dreamline-ai"),
  cloudinaryUploadPreset: readString("CLOUDINARY_UPLOAD_PRESET"),
  tavilyApiKey: readString("TAVILY_API_KEY"),
  exaApiKey: readString("EXA_API_KEY"),
  firecrawlApiKey: readString("FIRECRAWL_API_KEY"),
  jinaApiKey: readString("JINA_API_KEY"),
  openWeatherEnabled,
  openWeatherApiKey,
  googlePlacesEnabled,
  googlePlacesApiKey,
  geoapifyApiKey,
  geoapifyBaseUrl: readHttpsBaseUrl("GEOAPIFY_BASE_URL", "https://api.geoapify.com", ["api.geoapify.com"]),
  locationIqApiKey,
  locationIqBaseUrl: readHttpsBaseUrl("LOCATIONIQ_BASE_URL", "https://us1.locationiq.com", ["us1.locationiq.com", "eu1.locationiq.com"]),
  locationIqNearbyEnabled,
  tomtomApiKey,
  tomtomBaseUrl: readHttpsBaseUrl("TOMTOM_BASE_URL", "https://api.tomtom.com", ["api.tomtom.com"]),
  geoapifyDailyRequestLimit,
  locationIqDailyRequestLimit,
  tomtomNearbyMonthlyRequestLimit,
  tomtomReverseMonthlyRequestLimit,
  googlePlacesMonthlyRequestLimit,
  nominatimFallbackEnabled,
  nominatimDailyRequestLimit,
  locationTimeoutMs,
  locationCacheTtlSeconds,
  defaultNearbyRadiusMeters,
  jwtAccessSecret: jwtSecret,
  jwtAccessExpiresIn,
  bcryptRounds: readInt("BCRYPT_ROUNDS", 12, { min: isProduction ? 10 : 4, max: 15 }),
  logLevel,
  apiRateLimitMax: readInt("API_RATE_LIMIT_MAX", 0, { min: 0 }),
  apiRateLimitWindowMs: readInt("API_RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000, { min: 1000 }),
  authLoginMax: readInt("AUTH_LOGIN_MAX", 10, { min: 1 }),
  authLoginIpMax: readInt("AUTH_LOGIN_IP_MAX", 100, { min: 1 }),
  authLoginWindowMs: readInt("AUTH_LOGIN_WINDOW_MS", 15 * 60 * 1000, { min: 1000 }),
  authRegisterMax: readInt("AUTH_REGISTER_MAX", 10, { min: 1 }),
  authRegisterWindowMs: readInt("AUTH_REGISTER_WINDOW_MS", 60 * 60 * 1000, { min: 1000 })
});
