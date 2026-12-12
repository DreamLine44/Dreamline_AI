import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { AiConfigError, describeAiConfig, loadAiConfig, validateBaseUrl, validateModelsConfig } from "../../src/config/aiConfig.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const load = (env, opts) => loadAiConfig(env, opts);
const files = (obj) => ({ readFileSync: () => (typeof obj === "string" ? obj : JSON.stringify(obj)) });

test("defaults: nothing configured, sensible timeouts, discovery on", () => {
  const c = load({});
  assert.equal(c.requestTimeoutMs, 60000);
  assert.equal(c.streamIdleTimeoutMs, 30000);
  assert.equal(c.modelDiscoveryIntervalMs, 300000);
  assert.equal(c.discoverOnStart, true);
  assert.equal(c.providers.groq.apiKey, "");
  assert.equal(c.models.configured.length, 0);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.providers) && Object.isFrozen(c.providers.groq));
});

test("provider credentials are read and trimmed; the safe view never contains them", () => {
  const c = load({ GROQ_API_KEY: "  gsk_secret_value_1  ", GEMINI_API_KEY: "AIzaSecret", OPENROUTER_API_KEY: "sk-or-secret", UNOROUTER_API_KEY: "uno-secret", CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: "cf-secret" });
  assert.equal(c.providers.groq.apiKey, "gsk_secret_value_1");
  assert.equal(c.providers.unorouter.apiKey, "uno-secret");
  const safe = JSON.stringify(describeAiConfig(c));
  for (const secret of ["gsk_secret", "AIzaSecret", "sk-or-secret", "uno-secret", "cf-secret", ACCOUNT]) assert.ok(!safe.includes(secret), secret);
  assert.deepEqual(describeAiConfig(c).providers, { groq: { configured: true }, gemini: { configured: true }, openrouter: { configured: true }, unorouter: { configured: true }, cloudflare: { configured: true } });
  assert.equal(describeAiConfig(load({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT })).providers.cloudflare.configured, false, "needs both id and token");
});

test("invalid numbers, booleans and ids are rejected with clear messages", () => {
  assert.throws(() => load({ AI_REQUEST_TIMEOUT_MS: "abc" }), /AI_REQUEST_TIMEOUT_MS must be a whole number/);
  assert.throws(() => load({ AI_REQUEST_TIMEOUT_MS: "10" }), /between/);
  assert.throws(() => load({ AI_DISCOVER_ON_START: "maybe" }), /true or false/);
  assert.equal(load({ AI_DISCOVER_ON_START: "false" }).discoverOnStart, false);
  assert.throws(() => load({ AI_MODEL_DISCOVERY_INTERVAL_MS: "1000" }), /between 60000 and 604800000/);
  assert.equal(load({ AI_MODEL_DISCOVERY_INTERVAL_MS: "900000" }).modelDiscoveryIntervalMs, 900000);
  assert.throws(() => load({ CLOUDFLARE_ACCOUNT_ID: "not-an-id" }), /32-character/);
  assert.throws(() => load({ CLOUDFLARE_AI_GATEWAY_ID: "bad id!" }), /invalid characters/);
});

test("base URL overrides: https required in production, http only for localhost or non-production", () => {
  assert.equal(validateBaseUrl("https://api.example.com/v1/", "X", { isProduction: true }), "https://api.example.com/v1");
  assert.equal(validateBaseUrl("http://localhost:11434/v1", "X", { isProduction: true }), "http://localhost:11434/v1");
  assert.equal(validateBaseUrl("http://127.0.0.1:9000", "X", { isProduction: true }), "http://127.0.0.1:9000");
  assert.equal(validateBaseUrl("http://proxy.internal/v1", "X", { isProduction: false }), "http://proxy.internal/v1");
  assert.throws(() => validateBaseUrl("http://proxy.internal/v1", "X", { isProduction: true }), /https/);
  assert.throws(() => validateBaseUrl("ftp://x.test", "X", { isProduction: false }), /https/);
  assert.throws(() => validateBaseUrl("https://user:pw@x.test", "X", { isProduction: false }), /credentials/);
  assert.throws(() => validateBaseUrl("https://x.test/v1?key=1", "X", { isProduction: false }), /query/);
  assert.throws(() => validateBaseUrl("nope", "X", { isProduction: false }), /valid URL/);
  assert.equal(load({ GROQ_BASE_URL: "https://proxy.test/openai/v1/" }).providers.groq.baseUrl, "https://proxy.test/openai/v1");
  assert.throws(() => load({ GROQ_BASE_URL: "http://proxy.test" }, { isProduction: true }), /https/);
});

const good = {
  allowlist: ["groq:*"],
  blocklist: ["groq:bad-*"],
  defaults: { general: "groq:m1", coding: "groq:m2", providers: { groq: "m1" } },
  customProviders: [{ id: "ollama", displayName: "Ollama", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "OLLAMA_API_KEY", maxTokensParam: "max_tokens" }],
  models: [{ provider: "groq", id: "m1", kind: "chat", contextWindow: 131072, maxOutputTokens: 8192, capabilities: ["tool_calling", "json_mode"], excludeCapabilities: ["image_understanding"], tags: ["fast"] }, { provider: "ollama", id: "llama" }]
};

test("a valid models file loads; custom provider keys come from the environment, never the file", () => {
  const c = load({ AI_MODELS_CONFIG_PATH: "/x/models.json", OLLAMA_API_KEY: "local-secret-key" }, files(good));
  assert.equal(c.models.configured.length, 2);
  assert.deepEqual(c.models.defaults.slots, { general: "groq:m1", coding: "groq:m2" });
  assert.deepEqual(c.models.defaults.providers, { groq: "m1" });
  assert.equal(c.customProviders[0].apiKey, "local-secret-key");
  assert.equal(c.customProviders[0].baseUrl, "http://localhost:11434/v1");
  assert.ok(!JSON.stringify(describeAiConfig(c)).includes("local-secret-key"));
  const warned = load({ AI_MODELS_CONFIG_PATH: "/x/models.json" }, files(good));
  assert.match(warned.warnings[0], /OLLAMA_API_KEY/);
});

test("free-only mode and refresh intervals are validated and carried into the config", () => {
  const c = load({ FREE_ONLY_MODE: "false", AI_MODELS_CONFIG_PATH: "/x/models.json" }, files({
    ...good,
    freeOnly: { refreshIntervalMs: 120_000, discoveryIntervalMs: 180_000 }
  }));
  assert.equal(c.freeOnlyMode, false);
  assert.deepEqual(c.freeOnly, { refreshIntervalMs: 120_000, discoveryIntervalMs: 180_000 });
  assert.equal(c.modelDiscoveryIntervalMs, 180_000, "legacy models-file discovery interval remains a fallback");
  assert.equal(load({ AI_MODEL_DISCOVERY_INTERVAL_MS: "900000", AI_MODELS_CONFIG_PATH: "/x/models.json" }, files(good)).modelDiscoveryIntervalMs, 900_000);
  assert.equal(describeAiConfig(c).freeOnlyMode, false);
  assert.throws(() => validateModelsConfig({ ...good, freeOnly: { refreshIntervalMs: 1 } }), /refreshIntervalMs/);
  assert.throws(() => validateModelsConfig({ ...good, freeOnly: { unknown: 1 } }), /unknown key "unknown"/);
});

test("models file problems are rejected precisely (typos, unknown capabilities, bad references)", () => {
  const bad = (patch) => () => validateModelsConfig({ ...good, ...patch });
  assert.throws(bad({ modelz: [] }), /unknown key "modelz"/);
  assert.throws(bad({ models: [{ provider: "nope", id: "x" }] }), /not a known provider/);
  assert.throws(bad({ models: [{ provider: "groq" }] }), /id is required/);
  assert.throws(bad({ models: [{ provider: "groq", id: "x", capabilities: ["telepathy"] }] }), /known capabilities/);
  assert.throws(bad({ models: [{ provider: "groq", id: "x", kind: "weird" }] }), /kind/);
  assert.throws(bad({ models: [{ provider: "groq", id: "x", contextWindow: -5 }] }), /positive/);
  assert.throws(bad({ models: [{ provider: "groq", id: "x", extra: 1 }] }), /unknown key "extra"/);
  assert.throws(bad({ allowlist: ["no-colon"] }), /provider:model/);
  assert.throws(bad({ defaults: { general: "nocolon" } }), /provider:model/);
  assert.throws(bad({ defaults: { "Bad Slot": "a:b" } }), /lower_snake_case/);
  assert.throws(bad({ customProviders: [{ id: "groq", baseUrl: "https://x.test" }] }), /already in use/);
  assert.throws(bad({ customProviders: [{ id: "Bad ID", baseUrl: "https://x.test" }] }), /id must match/);
  assert.throws(bad({ customProviders: [{ id: "ok", baseUrl: "https://x.test", apiKeyEnv: "lowercase" }] }), /environment variable name/);
  assert.throws(bad({ customProviders: [{ id: "ok", baseUrl: "https://x.test", apiKey: "pasted-secret" }] }), /unknown key "apiKey"/, "secrets cannot be placed in the file");
  assert.throws(bad({ customProviders: "nope" }), /customProviders must be an array/);
  assert.throws(bad({ models: "nope" }), /models must be an array/);
  assert.throws(bad({ customProviders: [{ id: "ok", baseUrl: "https://x.test", displayName: 42 }] }), /displayName must be a string/);
  assert.throws(bad({ customProviders: [{ id: "ok", baseUrl: "https://x.test", imageInput: "yes" }] }), /imageInput must be true or false/);
  assert.throws(bad({ defaults: { general: "unknown:model" } }), /unknown provider id/);
  assert.throws(bad({ defaults: { providers: { unknown: "model" } } }), /unknown provider id/);
  assert.throws(() => validateModelsConfig([]), /JSON object/);
});

test("an unreadable or malformed models file fails loudly at startup", () => {
  assert.throws(() => load({ AI_MODELS_CONFIG_PATH: "/nope.json" }, { readFileSync: () => { const e = new Error("x"); e.code = "ENOENT"; throw e; } }), (e) => e instanceof AiConfigError && /ENOENT/.test(e.message));
  assert.throws(() => load({ AI_MODELS_CONFIG_PATH: "/x.json" }, files("{not json")), /not valid JSON/);
  assert.throws(() => load({ AI_MODELS_CONFIG_PATH: "/x.json" }, { ...files({ customProviders: [{ id: "remote", baseUrl: "http://remote.example.com/v1" }] }), isProduction: true }), /https/);
});

/* ------------------------- routing, retries, limits ------------------- */

test("routing, retry, breaker and usage settings have safe defaults", () => {
  const c = load({});
  assert.deepEqual({ ...c.executor }, { maxRetriesPerModel: 1, retryBaseDelayMs: 500, retryMaxDelayMs: 8000, maxRetryAfterMs: 15000, totalTimeoutMs: 120000, maxAttempts: 100 });
  assert.deepEqual({ ...c.breaker }, { failureThreshold: 5, cooldownMs: 30000 });
  assert.equal(c.usage.retentionDays, 365);
  assert.deepEqual({ ...c.usage.limits }, { dailyTokens: 0, monthlyTokens: 0, monthlySpendUsd: 0 }, "limits are off unless configured");
  assert.deepEqual({ ...c.routing }, { providerPriority: [], modelPriority: [], outputReserve: undefined, weights: {} });
});

test("retry, breaker and limit settings are read and validated", () => {
  const c = load({ AI_MAX_RETRIES_PER_MODEL: "3", AI_BREAKER_FAILURE_THRESHOLD: "2", AI_USAGE_RETENTION_DAYS: "0", AI_USER_DAILY_TOKEN_LIMIT: "1000", AI_USER_MONTHLY_SPEND_LIMIT_USD: "12.50" });
  assert.equal(c.executor.maxRetriesPerModel, 3);
  assert.equal(c.breaker.failureThreshold, 2);
  assert.equal(c.usage.retentionDays, 0);
  assert.equal(c.usage.limits.dailyTokens, 1000);
  assert.equal(c.usage.limits.monthlySpendUsd, 12.5);
  for (const [env, pattern] of [
    [{ AI_MAX_RETRIES_PER_MODEL: "9" }, /between 0 and 5/],
    [{ AI_MAX_RETRIES_PER_MODEL: "-1" }, /whole number/],
    [{ AI_MAX_ATTEMPTS: "0" }, /between 1 and 100/],
    [{ AI_MAX_ATTEMPTS: "101" }, /between 1 and 100/],
    [{ AI_RETRY_BASE_DELAY_MS: "5000", AI_RETRY_MAX_DELAY_MS: "100" }, /must not be smaller/],
    [{ AI_BREAKER_FAILURE_THRESHOLD: "0" }, /between 1 and 50/],
    [{ AI_USER_MONTHLY_SPEND_LIMIT_USD: "abc" }, /must be a number/],
    [{ AI_USER_MONTHLY_SPEND_LIMIT_USD: "-5" }, /must be a number/],
    [{ AI_USAGE_RETENTION_DAYS: "99999" }, /between 0 and 3650/],
    [{ AI_TOTAL_TIMEOUT_MS: "10" }, /between/]
  ]) assert.throws(() => load(env), pattern, JSON.stringify(env));
});

test("a routing section is validated strictly and carried into the config", () => {
  const file = { routing: { providerPriority: ["groq", "ollama"], modelPriority: ["groq:m1"], outputReserve: 2048, weights: { high: { quality: 0.7, cost: 0 } } }, customProviders: [{ id: "ollama", baseUrl: "http://localhost:11434/v1" }] };
  const c = load({ AI_MODELS_CONFIG_PATH: "/x.json" }, files(file));
  assert.deepEqual([...c.routing.providerPriority], ["groq", "ollama"]);
  assert.equal(c.routing.outputReserve, 2048);
  assert.deepEqual({ ...c.routing.weights.high }, { quality: 0.7, cost: 0 });

  const bad = (routing) => () => validateModelsConfig({ routing });
  assert.throws(bad("nope"), /must be an object/);
  assert.throws(bad({ providerPriority: ["unknown"] }), /known provider ids/);
  assert.throws(bad({ providerPriority: ["groq", "groq"] }), /twice/);
  assert.throws(bad({ modelPriority: ["no-colon"] }), /provider:model/);
  assert.throws(bad({ modelPriority: ["nobody:m"] }), /provider:model/);
  assert.throws(bad({ modelPriority: ["groq:m", "groq:m"] }), /twice/);
  assert.throws(bad({ outputReserve: 0 }), /outputReserve/);
  assert.throws(bad({ weights: { extreme: {} } }), /profiles are low, medium and high/);
  assert.throws(bad({ weights: { low: { speed: 1 } } }), /unknown key "speed"/);
  assert.throws(bad({ weights: { low: { cost: -1 } } }), /between 0 and 10/);
  assert.throws(bad({ weights: { low: { cost: 0, quality: 0 } } }), /at least one positive weight/);
  assert.throws(bad({ extra: 1 }), /unknown key "extra"/);
});

test("the safe config view includes the new settings and still no secrets", () => {
  const c = load({ GROQ_API_KEY: "gsk_secret_value_1234", AI_USER_DAILY_TOKEN_LIMIT: "500" });
  const view = describeAiConfig(c);
  assert.equal(view.usage.limits.dailyTokens, 500);
  assert.equal(view.modelDiscoveryIntervalMs, 300000);
  assert.equal(view.retry.maxAttempts, 100);
  assert.equal(view.breaker.failureThreshold, 5);
  assert.ok(!JSON.stringify(view).includes("gsk_secret"));
});
