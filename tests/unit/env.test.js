import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const envModule = pathToFileURL(resolve("src/config/env.js")).href;
const goodSecret = randomBytes(48).toString("base64url");

// Loads config/env.js in a clean child process (cwd = temp dir so no developer .env is picked up).
function loadEnv(vars) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `const { env } = await import(${JSON.stringify(envModule)}); console.log(JSON.stringify(env));`],
    { cwd: tmpdir(), encoding: "utf8", env: { PATH: process.env.PATH, ...vars } }
  );
  return { ok: result.status === 0, out: result.stdout, err: result.stderr };
}

const prod = {
  NODE_ENV: "production",
  MONGODB_URI: "mongodb://127.0.0.1/x",
  JWT_ACCESS_SECRET: goodSecret,
  CLIENT_ORIGIN: "https://app.example.com",
  TRUST_PROXY: "1"
};

test("a valid production configuration loads", () => {
  const result = loadEnv(prod);
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).isProduction, true);
  assert.equal(JSON.parse(result.out).tavilyApiKey, "");
});

test("self-hosted live voice URL is optional and rejects non-WebSocket or credential-bearing URLs", () => {
  const defaults = JSON.parse(loadEnv({}).out);
  assert.equal(defaults.liveVoiceServiceUrl, "");
  const serviceToken = "voice-service-token-that-is-at-least-32-characters";
  const configured = loadEnv({
    LIVE_VOICE_SERVICE_URL: "wss://voice.example.com/v1/realtime",
    LIVE_VOICE_SERVICE_TOKEN: serviceToken
  });
  assert.equal(configured.ok, true, configured.err);
  assert.equal(JSON.parse(configured.out).liveVoiceServiceUrl, "wss://voice.example.com/v1/realtime");
  assert.equal(JSON.parse(configured.out).liveVoiceServiceToken, serviceToken);
  assert.match(loadEnv({ LIVE_VOICE_SERVICE_URL: "wss://voice.example.com/v1/realtime" }).err, /TOKEN is required/);
  assert.match(loadEnv({
    LIVE_VOICE_SERVICE_URL: "wss://voice.example.com/v1/realtime",
    LIVE_VOICE_SERVICE_TOKEN: "short"
  }).err, /at least 32 characters/);
  assert.match(loadEnv({ LIVE_VOICE_SERVICE_URL: "https://voice.example.com/v1/realtime" }).err, /ws:\/\/ or wss:\/\//);
  assert.match(loadEnv({ LIVE_VOICE_SERVICE_URL: "ws://user:pass@voice.example.com/v1/realtime" }).err, /without credentials/);
  assert.match(loadEnv({ ...prod, LIVE_VOICE_SERVICE_URL: "ws://voice.example.com/v1/realtime" }).err, /must use wss:\/\/ for remote production/);
  assert.equal(loadEnv({ ...prod, LIVE_VOICE_SERVICE_URL: "ws://127.0.0.1:8765/v1/realtime" }).ok, true);
});

test("Tavily Search key is optional and loaded from the server environment", () => {
  const result = loadEnv({ TAVILY_API_KEY: "tavily-test-key" });
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).tavilyApiKey, "tavily-test-key");
});

test("Exa Search key is optional and loaded from the server environment", () => {
  const result = loadEnv({ EXA_API_KEY: "exa-test-key" });
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).exaApiKey, "exa-test-key");
});

test("OpenWeather key is optional and loaded from the server environment", () => {
  const result = loadEnv({ OPENWEATHER_API_KEY: "weather-test-key" });
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).openWeatherApiKey, "weather-test-key");
  assert.equal(JSON.parse(result.out).openWeatherEnabled, false);

  const enabled = loadEnv({ OPENWEATHER_ENABLED: "true", OPENWEATHER_API_KEY: "weather-test-key" });
  assert.equal(enabled.ok, true, enabled.err);
  assert.equal(JSON.parse(enabled.out).openWeatherEnabled, true);

  assert.match(loadEnv({ OPENWEATHER_ENABLED: "true" }).err, /OPENWEATHER_API_KEY is required/);
  assert.match(loadEnv({ OPENWEATHER_ENABLED: "yes" }).err, /OPENWEATHER_ENABLED must be true or false/);
});

test("Google Places is disabled by default and requires an explicit enabled flag and key", () => {
  const defaults = JSON.parse(loadEnv({ GOOGLE_PLACES_API_KEY: "google-test-key" }).out);
  assert.equal(defaults.googlePlacesEnabled, false);
  assert.equal(defaults.googlePlacesApiKey, "google-test-key");

  const enabled = loadEnv({
    GOOGLE_PLACES_ENABLED: "true",
    GOOGLE_PLACES_API_KEY: "google-test-key",
    GOOGLE_PLACES_MONTHLY_REQUEST_LIMIT: "100"
  });
  assert.equal(enabled.ok, true, enabled.err);
  assert.equal(JSON.parse(enabled.out).googlePlacesEnabled, true);

  assert.match(loadEnv({ GOOGLE_PLACES_ENABLED: "true" }).err, /GOOGLE_PLACES_API_KEY is required/);
  assert.match(loadEnv({
    GOOGLE_PLACES_ENABLED: "true",
    GOOGLE_PLACES_API_KEY: "google-test-key"
  }).err, /GOOGLE_PLACES_MONTHLY_REQUEST_LIMIT must be greater than zero/);
  assert.match(loadEnv({ GOOGLE_PLACES_ENABLED: "yes" }).err, /GOOGLE_PLACES_ENABLED must be true or false/);
});

test("location provider keys are optional and provider URLs and budgets are validated", () => {
  const defaults = JSON.parse(loadEnv({}).out);
  assert.equal(defaults.geoapifyApiKey, "");
  assert.equal(defaults.geoapifyBaseUrl, "https://api.geoapify.com");
  assert.equal(defaults.locationIqBaseUrl, "https://us1.locationiq.com");
  assert.equal(defaults.locationIqNearbyEnabled, false);
  assert.equal(defaults.tomtomBaseUrl, "https://api.tomtom.com");
  assert.equal(defaults.locationTimeoutMs, 5000);
  assert.equal(defaults.locationCacheTtlSeconds, 60);
  assert.equal(defaults.defaultNearbyRadiusMeters, 1000);
  assert.equal(defaults.geoapifyDailyRequestLimit, 1000);
  assert.equal(defaults.locationIqDailyRequestLimit, 2000);
  assert.equal(defaults.tomtomNearbyMonthlyRequestLimit, 1000);
  assert.equal(defaults.tomtomReverseMonthlyRequestLimit, 8000);
  assert.equal(defaults.googlePlacesMonthlyRequestLimit, 0);
  assert.equal(defaults.nominatimFallbackEnabled, true);
  assert.equal(defaults.nominatimDailyRequestLimit, 500);

  const configured = loadEnv({
    GEOAPIFY_API_KEY: "geo-test-key",
    LOCATIONIQ_API_KEY: "locationiq-test-key",
    TOMTOM_API_KEY: "tomtom-test-key"
  });
  assert.equal(configured.ok, true, configured.err);
  assert.equal(JSON.parse(configured.out).geoapifyApiKey, "geo-test-key");
  assert.equal(JSON.parse(configured.out).tomtomApiKey, "tomtom-test-key");
  assert.equal(JSON.parse(configured.out).locationIqDailyRequestLimit, 2000);

  const locationIqNearbyEnabled = loadEnv({
    LOCATIONIQ_API_KEY: "locationiq-test-key",
    LOCATIONIQ_NEARBY_ENABLED: "true"
  });
  assert.equal(locationIqNearbyEnabled.ok, true, locationIqNearbyEnabled.err);
  assert.equal(JSON.parse(locationIqNearbyEnabled.out).locationIqNearbyEnabled, true);

  assert.match(loadEnv({ LOCATIONIQ_NEARBY_ENABLED: "true" }).err, /LOCATIONIQ_API_KEY is required/);
  assert.match(loadEnv({ GEOAPIFY_BASE_URL: "http://api.geoapify.com" }).err, /GEOAPIFY_BASE_URL must use HTTPS/);
  assert.match(loadEnv({ TOMTOM_BASE_URL: "https://example.com" }).err, /TOMTOM_BASE_URL must use HTTPS/);
  assert.match(loadEnv({ LOCATION_TIMEOUT_MS: "100" }).err, /LOCATION_TIMEOUT_MS must be between/);
  assert.match(loadEnv({ DEFAULT_NEARBY_RADIUS_METERS: "1500" }).err, /must be one of/);
  assert.match(loadEnv({
    NOMINATIM_FALLBACK_ENABLED: "true",
    NOMINATIM_DAILY_REQUEST_LIMIT: "0"
  }).err, /NOMINATIM_DAILY_REQUEST_LIMIT must be greater than zero/);
  assert.equal(JSON.parse(loadEnv({ NOMINATIM_FALLBACK_ENABLED: "false" }).out).nominatimFallbackEnabled, false);
});

test("Firecrawl key is optional and loaded from the server environment", () => {
  const result = loadEnv({ FIRECRAWL_API_KEY: "firecrawl-test-key" });
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).firecrawlApiKey, "firecrawl-test-key");
});

test("Jina Reader key is optional and loaded from the server environment", () => {
  const result = loadEnv({ JINA_API_KEY: "jina-test-key" });
  assert.equal(result.ok, true, result.err);
  assert.equal(JSON.parse(result.out).jinaApiKey, "jina-test-key");
});

test("non-numeric PORT and BCRYPT_ROUNDS are rejected instead of becoming NaN", () => {
  assert.match(loadEnv({ PORT: "abc" }).err, /PORT must be a whole number/);
  assert.match(loadEnv({ BCRYPT_ROUNDS: "abc" }).err, /BCRYPT_ROUNDS must be a whole number/);
  assert.match(loadEnv({ PORT: "70000" }).err, /PORT must be between/);
});

test("production requires a real JWT secret", () => {
  assert.match(loadEnv({ ...prod, JWT_ACCESS_SECRET: "" }).err, /Missing required environment variable: JWT_ACCESS_SECRET/);
  assert.match(loadEnv({ ...prod, MONGODB_URI: "" }).err, /Missing required environment variable: MONGODB_URI/);
  assert.match(loadEnv({ ...prod, CLIENT_ORIGIN: "" }).err, /Missing required environment variable: CLIENT_ORIGIN/);
  assert.match(loadEnv({ ...prod, TRUST_PROXY: "" }).err, /Missing required environment variable: TRUST_PROXY/);
});

test("placeholder, short and repetitive secrets are rejected in every environment", () => {
  const placeholder = "replace_with_a_long_random_secret_at_least_32_characters";
  assert.match(loadEnv({ ...prod, JWT_ACCESS_SECRET: placeholder }).err, /placeholder/);
  assert.match(loadEnv({ JWT_ACCESS_SECRET: placeholder }).err, /placeholder/);
  assert.match(loadEnv({ JWT_ACCESS_SECRET: "short" }).err, /at least 32/);
  assert.match(loadEnv({ JWT_ACCESS_SECRET: "a".repeat(40) }).err, /too repetitive/);
});

test("production refuses weak bcrypt cost; development allows a low one", () => {
  assert.match(loadEnv({ ...prod, BCRYPT_ROUNDS: "6" }).err, /BCRYPT_ROUNDS must be between 10/);
  assert.equal(loadEnv({ BCRYPT_ROUNDS: "6" }).ok, true);
});

test("CORS origins must be explicit; wildcards and malformed values are rejected", () => {
  assert.match(loadEnv({ CLIENT_ORIGIN: "*" }).err, /CLIENT_ORIGIN/);
  assert.match(loadEnv({ CLIENT_ORIGIN: "https://app.example.com/" }).err, /bare origins/);
  const ok = loadEnv({ CLIENT_ORIGIN: "https://a.example.com, http://localhost:5173" });
  assert.equal(ok.ok, true, ok.err);
  assert.deepEqual(JSON.parse(ok.out).clientOrigins, ["https://a.example.com", "http://localhost:5173"]);
});

test("production CORS rejects remote HTTP origins", () => {
  assert.match(loadEnv({ ...prod, CLIENT_ORIGIN: "http://app.example.com" }).err, /must use https in production/);
  assert.equal(loadEnv({ ...prod, CLIENT_ORIGIN: "https://app.example.com" }).ok, true);
});

test("API prefix and JWT expiry are validated", () => {
  assert.match(loadEnv({ API_PREFIX: "api/v1" }).err, /API_PREFIX/);
  assert.match(loadEnv({ API_PREFIX: "/api//v1" }).err, /API_PREFIX/);
  assert.match(loadEnv({ JWT_ACCESS_EXPIRES_IN: "soon" }).err, /JWT_ACCESS_EXPIRES_IN/);
  assert.match(loadEnv({ JWT_ACCESS_EXPIRES_IN: "0m" }).err, /JWT_ACCESS_EXPIRES_IN/);
  assert.equal(JSON.parse(loadEnv({ API_PREFIX: "/api/v1/" }).out).apiPrefix, "/api/v1");
});

test("TRUST_PROXY and NODE_ENV are validated", () => {
  assert.match(loadEnv({ TRUST_PROXY: "yes" }).err, /TRUST_PROXY must be a whole number/);
  assert.equal(JSON.parse(loadEnv({ TRUST_PROXY: "1" }).out).trustProxy, 1);
  assert.equal(JSON.parse(loadEnv({}).out).trustProxy, false);
  assert.match(loadEnv({ NODE_ENV: "prod" }).err, /NODE_ENV must be one of/);
});

test("environment-specific local file is loaded in development without overriding shell variables", () => {
  const dir = mkdtempSync(join(tmpdir(), "universal-ai-env-"));
  try {
    writeFileSync(join(dir, ".env.development.local"), [
      "NODE_ENV=development",
      "MONGODB_URI=mongodb://from-file.example/test",
      "PORT=5123",
      "JWT_ACCESS_SECRET=from-file-secret-that-is-long-enough-and-not-repetitive"
    ].join("\n"));
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `const { env } = await import(${JSON.stringify(envModule)}); console.log(JSON.stringify(env));`],
      { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, MONGODB_URI: "mongodb://from-shell.example/test" } }
    );
    assert.equal(result.status, 0, result.err);
    const loaded = JSON.parse(result.stdout);
    assert.equal(loaded.mongoUri, "mongodb://from-shell.example/test");
    assert.equal(loaded.port, 5123);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
