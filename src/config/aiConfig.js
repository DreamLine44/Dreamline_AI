import fs from "node:fs";
import { ALL_CAPABILITIES, ModelKind, isCapability } from "../ai/capabilities.js";

// Reads AI provider settings from the environment plus an OPTIONAL operator models file.
// This module is pure (it takes an env object) so it can be tested without touching process.env.
// Secrets are read here and nowhere else; describeAiConfig() is the only safe view of the result.

export class AiConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "AiConfigError";
  }
}

const BUILTIN_PROVIDER_IDS = ["groq", "gemini", "openrouter", "unorouter", "cloudflare"];
const PROVIDER_ID = /^[a-z][a-z0-9_-]{1,31}$/;
const MODEL_KINDS = new Set(Object.values(ModelKind));

function str(source, name, fallback = "") {
  return source[name]?.trim() || fallback;
}

function int(source, name, fallback, { min, max }) {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new AiConfigError(`${name} must be a whole number.`);
  const value = Number(raw);
  if (value < min || value > max) throw new AiConfigError(`${name} must be between ${min} and ${max}.`);
  return value;
}

function dec(source, name, fallback, { min, max }) {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new AiConfigError(`${name} must be a number.`);
  const value = Number(raw);
  if (value < min || value > max) throw new AiConfigError(`${name} must be between ${min} and ${max}.`);
  return value;
}

function bool(source, name, fallback) {
  const raw = source[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["true", "1", "yes"].includes(raw)) return true;
  if (["false", "0", "no"].includes(raw)) return false;
  throw new AiConfigError(`${name} must be true or false.`);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function validateBaseUrl(raw, name, { isProduction }) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AiConfigError(`${name} is not a valid URL.`);
  }
  if (url.username || url.password) throw new AiConfigError(`${name} must not contain credentials.`);
  if (url.search || url.hash) throw new AiConfigError(`${name} must not contain a query string or fragment.`);
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || !isProduction))) {
    throw new AiConfigError(`${name} must use https${isProduction ? " in production (http is only allowed for localhost)" : ""}.`);
  }
  return url.href.replace(/\/+$/, "");
}

function baseUrl(source, name, fallback, ctx) {
  const raw = str(source, name);
  return raw ? validateBaseUrl(raw, name, ctx) : fallback;
}

function only(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new AiConfigError(`${path}: unknown key "${key}". Allowed: ${allowed.join(", ")}.`);
  }
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const patternList = (value, path) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.includes(":"))) {
    throw new AiConfigError(`${path} must be an array of "provider:model" patterns (use * as a wildcard).`);
  }
  return value;
};

const WEIGHT_KEYS = ["quality", "latency", "reliability", "cost", "priority"];

function validateRouting(routing, providerIds) {
  if (routing === undefined) return { providerPriority: [], modelPriority: [], outputReserve: undefined, weights: {} };
  if (!isObj(routing)) throw new AiConfigError("routing must be an object.");
  only(routing, ["providerPriority", "modelPriority", "outputReserve", "weights"], "routing");

  const providerPriority = routing.providerPriority ?? [];
  if (!Array.isArray(providerPriority) || providerPriority.some((p) => !providerIds.has(p))) {
    throw new AiConfigError(`routing.providerPriority must list known provider ids (${[...providerIds].join(", ")}).`);
  }
  if (new Set(providerPriority).size !== providerPriority.length) throw new AiConfigError("routing.providerPriority lists a provider twice.");

  const modelPriority = routing.modelPriority ?? [];
  if (!Array.isArray(modelPriority) || modelPriority.some((m) => typeof m !== "string" || !providerIds.has(m.split(":")[0]) || !m.includes(":"))) {
    throw new AiConfigError('routing.modelPriority must list "provider:model" references for known providers.');
  }
  if (new Set(modelPriority).size !== modelPriority.length) throw new AiConfigError("routing.modelPriority lists a model twice.");

  if (routing.outputReserve !== undefined && (!Number.isInteger(routing.outputReserve) || routing.outputReserve < 1 || routing.outputReserve > 100_000)) {
    throw new AiConfigError("routing.outputReserve must be a whole number between 1 and 100000.");
  }

  const weights = {};
  for (const [profile, w] of Object.entries(routing.weights ?? {})) {
    if (!["low", "medium", "high"].includes(profile)) throw new AiConfigError(`routing.weights.${profile}: profiles are low, medium and high.`);
    if (!isObj(w)) throw new AiConfigError(`routing.weights.${profile} must be an object.`);
    only(w, WEIGHT_KEYS, `routing.weights.${profile}`);
    for (const [k, v] of Object.entries(w)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 10) throw new AiConfigError(`routing.weights.${profile}.${k} must be a number between 0 and 10.`);
    }
    if (Object.values(w).every((v) => v === 0)) throw new AiConfigError(`routing.weights.${profile} must contain at least one positive weight.`);
    weights[profile] = { ...w };
  }
  return { providerPriority: [...providerPriority], modelPriority: [...modelPriority], outputReserve: routing.outputReserve, weights };
}

export function validateModelsConfig(json, { builtinIds = BUILTIN_PROVIDER_IDS } = {}) {
  if (!isObj(json)) throw new AiConfigError("The models config must be a JSON object.");
  only(json, ["allowlist", "blocklist", "defaults", "models", "customProviders", "routing", "freeOnly"], "models config");

  const allowlist = patternList(json.allowlist, "allowlist");
  const blocklist = patternList(json.blocklist, "blocklist");
  if (json.customProviders !== undefined && !Array.isArray(json.customProviders)) {
    throw new AiConfigError("customProviders must be an array.");
  }
  if (json.models !== undefined && !Array.isArray(json.models)) {
    throw new AiConfigError("models must be an array.");
  }

  const defaults = { slots: {}, providers: {} };
  if (json.defaults !== undefined) {
    if (!isObj(json.defaults)) throw new AiConfigError("defaults must be an object.");
    for (const [slot, value] of Object.entries(json.defaults)) {
      if (slot === "providers") {
        if (!isObj(value)) throw new AiConfigError("defaults.providers must be an object of providerId -> modelId.");
        for (const [pid, mid] of Object.entries(value)) {
          if (typeof mid !== "string" || !mid) throw new AiConfigError(`defaults.providers.${pid} must be a model id.`);
          defaults.providers[pid] = mid;
        }
      } else {
        if (!/^[a-z][a-z0-9_]{0,31}$/.test(slot)) throw new AiConfigError(`defaults.${slot}: slot names are lower_snake_case.`);
        if (typeof value !== "string" || !value.includes(":")) throw new AiConfigError(`defaults.${slot} must be a "provider:model" reference.`);
        defaults.slots[slot] = value;
      }
    }
  }

  const customProviders = [];
  for (const [i, p] of (json.customProviders ?? []).entries()) {
    const path = `customProviders[${i}]`;
    if (!isObj(p)) throw new AiConfigError(`${path} must be an object.`);
    only(p, ["id", "displayName", "baseUrl", "apiKeyEnv", "maxTokensParam", "imageInput"], path);
    if (!PROVIDER_ID.test(p.id ?? "")) throw new AiConfigError(`${path}.id must match ${PROVIDER_ID}.`);
    if (builtinIds.includes(p.id) || customProviders.some((c) => c.id === p.id)) throw new AiConfigError(`${path}.id "${p.id}" is already in use.`);
    if (typeof p.baseUrl !== "string") throw new AiConfigError(`${path}.baseUrl is required.`);
    if (p.displayName !== undefined && typeof p.displayName !== "string") throw new AiConfigError(`${path}.displayName must be a string.`);
    if (p.apiKeyEnv !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(p.apiKeyEnv)) throw new AiConfigError(`${path}.apiKeyEnv must be an environment variable name.`);
    if (p.maxTokensParam !== undefined && !["max_tokens", "max_completion_tokens"].includes(p.maxTokensParam)) throw new AiConfigError(`${path}.maxTokensParam must be max_tokens or max_completion_tokens.`);
    if (p.imageInput !== undefined && typeof p.imageInput !== "boolean") throw new AiConfigError(`${path}.imageInput must be true or false.`);
    customProviders.push({ id: p.id, displayName: p.displayName, baseUrl: p.baseUrl, apiKeyEnv: p.apiKeyEnv, maxTokensParam: p.maxTokensParam, imageInput: p.imageInput === true });
  }

  const providerIds = new Set([...builtinIds, ...customProviders.map((c) => c.id)]);
  for (const [slot, ref] of Object.entries(json.defaults?.providers ?? {})) {
    if (!providerIds.has(slot)) throw new AiConfigError(`defaults.providers.${slot}: unknown provider id "${slot}".`);
  }
  for (const [slot, ref] of Object.entries(json.defaults ?? {})) {
    if (slot === "providers") continue;
    const providerId = typeof ref === "string" ? ref.split(":")[0] : "";
    if (!providerIds.has(providerId)) throw new AiConfigError(`defaults.${slot}: unknown provider id "${providerId}".`);
  }
  const models = [];
  for (const [i, m] of (json.models ?? []).entries()) {
    const path = `models[${i}]`;
    if (!isObj(m)) throw new AiConfigError(`${path} must be an object.`);
    only(m, ["provider", "id", "displayName", "kind", "contextWindow", "maxOutputTokens", "capabilities", "excludeCapabilities", "tags"], path);
    if (!providerIds.has(m.provider)) throw new AiConfigError(`${path}.provider "${m.provider}" is not a known provider.`);
    if (typeof m.id !== "string" || !m.id.trim()) throw new AiConfigError(`${path}.id is required.`);
    if (m.kind !== undefined && !MODEL_KINDS.has(m.kind)) throw new AiConfigError(`${path}.kind must be one of ${[...MODEL_KINDS].join(", ")}.`);
    for (const key of ["contextWindow", "maxOutputTokens"]) {
      if (m[key] !== undefined && (!Number.isInteger(m[key]) || m[key] <= 0)) throw new AiConfigError(`${path}.${key} must be a positive whole number.`);
    }
    for (const key of ["capabilities", "excludeCapabilities"]) {
      const list = m[key] ?? [];
      if (!Array.isArray(list) || list.some((c) => !isCapability(c))) {
        throw new AiConfigError(`${path}.${key} must be an array of known capabilities: ${ALL_CAPABILITIES.join(", ")}.`);
      }
    }
    if (m.tags !== undefined && (!Array.isArray(m.tags) || m.tags.some((t) => typeof t !== "string" || !t))) throw new AiConfigError(`${path}.tags must be an array of strings.`);
    models.push({
      provider: m.provider,
      id: m.id.trim(),
      displayName: m.displayName,
      kind: m.kind,
      contextWindow: m.contextWindow,
      maxOutputTokens: m.maxOutputTokens,
      capabilities: m.capabilities ?? [],
      excludeCapabilities: m.excludeCapabilities ?? [],
      tags: m.tags ?? []
    });
  }

  const routing = validateRouting(json.routing, providerIds);
  const freeOnly = { refreshIntervalMs: 6 * 60 * 60 * 1000, discoveryIntervalMs: 300_000 };
  if (json.freeOnly !== undefined) {
    if (!isObj(json.freeOnly)) throw new AiConfigError("freeOnly must be an object.");
    only(json.freeOnly, ["refreshIntervalMs", "discoveryIntervalMs"], "freeOnly");
    for (const key of ["refreshIntervalMs", "discoveryIntervalMs"]) {
      if (json.freeOnly[key] !== undefined && (!Number.isInteger(json.freeOnly[key]) || json.freeOnly[key] < 60_000 || json.freeOnly[key] > 7 * 24 * 60 * 60 * 1000)) {
        throw new AiConfigError(`freeOnly.${key} must be a whole number between 60000 and 604800000.`);
      }
      if (json.freeOnly[key] !== undefined) freeOnly[key] = json.freeOnly[key];
    }
  }
  return { allowlist, blocklist, defaults, models, customProviders, routing, freeOnly };
}

export function loadAiConfig(source = process.env, { isProduction = false, readFileSync = fs.readFileSync } = {}) {
  const ctx = { isProduction };
  const warnings = [];

  const cloudflareAccountId = str(source, "CLOUDFLARE_ACCOUNT_ID");
  if (cloudflareAccountId && !/^[0-9a-f]{32}$/i.test(cloudflareAccountId)) {
    throw new AiConfigError("CLOUDFLARE_ACCOUNT_ID must be the 32-character hexadecimal account id.");
  }
  const gatewayId = str(source, "CLOUDFLARE_AI_GATEWAY_ID");
  if (gatewayId && !/^[A-Za-z0-9_-]{1,64}$/.test(gatewayId)) throw new AiConfigError("CLOUDFLARE_AI_GATEWAY_ID contains invalid characters.");

  let models = {
    allowlist: [],
    blocklist: [],
    defaults: { slots: {}, providers: {} },
    models: [],
    customProviders: [],
    routing: { providerPriority: [], modelPriority: [], outputReserve: undefined, weights: {} },
    freeOnly: { refreshIntervalMs: 6 * 60 * 60 * 1000, discoveryIntervalMs: 300_000 }
  };
  const modelsPath = str(source, "AI_MODELS_CONFIG_PATH");
  if (modelsPath) {
    let text;
    try {
      text = readFileSync(modelsPath, "utf8");
    } catch (error) {
      throw new AiConfigError(`AI_MODELS_CONFIG_PATH could not be read: ${error.code || error.message}`);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new AiConfigError(`AI_MODELS_CONFIG_PATH is not valid JSON: ${error.message}`);
    }
    models = validateModelsConfig(json);
  }

  const customProviders = models.customProviders.map((p) => {
    const apiKey = p.apiKeyEnv ? str(source, p.apiKeyEnv) : "";
    if (p.apiKeyEnv && !apiKey) warnings.push(`Custom provider "${p.id}" expects ${p.apiKeyEnv}, which is not set.`);
    return { ...p, baseUrl: validateBaseUrl(p.baseUrl, `customProviders.${p.id}.baseUrl`, ctx), apiKey };
  });

  const executor = {
    maxRetriesPerModel: int(source, "AI_MAX_RETRIES_PER_MODEL", 1, { min: 0, max: 5 }),
    retryBaseDelayMs: int(source, "AI_RETRY_BASE_DELAY_MS", 500, { min: 10, max: 60_000 }),
    retryMaxDelayMs: int(source, "AI_RETRY_MAX_DELAY_MS", 8000, { min: 10, max: 120_000 }),
    maxRetryAfterMs: int(source, "AI_MAX_RETRY_AFTER_MS", 15_000, { min: 0, max: 300_000 }),
    totalTimeoutMs: int(source, "AI_TOTAL_TIMEOUT_MS", 120_000, { min: 1000, max: 1_800_000 }),
    maxAttempts: int(source, "AI_MAX_ATTEMPTS", 100, { min: 1, max: 100 })
  };
  if (executor.retryMaxDelayMs < executor.retryBaseDelayMs) throw new AiConfigError("AI_RETRY_MAX_DELAY_MS must not be smaller than AI_RETRY_BASE_DELAY_MS.");

  return Object.freeze({
    requestTimeoutMs: int(source, "AI_REQUEST_TIMEOUT_MS", 60_000, { min: 1000, max: 600_000 }),
    streamIdleTimeoutMs: int(source, "AI_STREAM_IDLE_TIMEOUT_MS", 30_000, { min: 1000, max: 300_000 }),
    discoveryTimeoutMs: int(source, "AI_DISCOVERY_TIMEOUT_MS", 15_000, { min: 1000, max: 120_000 }),
    modelDiscoveryIntervalMs: int(source, "AI_MODEL_DISCOVERY_INTERVAL_MS", models.freeOnly.discoveryIntervalMs, { min: 60_000, max: 604_800_000 }),
    discoverOnStart: bool(source, "AI_DISCOVER_ON_START", true),
    freeOnlyMode: bool(source, "FREE_ONLY_MODE", true),
    providers: Object.freeze({
      groq: Object.freeze({ apiKey: str(source, "GROQ_API_KEY"), baseUrl: baseUrl(source, "GROQ_BASE_URL", undefined, ctx) }),
      gemini: Object.freeze({ apiKey: str(source, "GEMINI_API_KEY"), baseUrl: baseUrl(source, "GEMINI_BASE_URL", undefined, ctx) }),
      openrouter: Object.freeze({
        apiKey: str(source, "OPENROUTER_API_KEY"),
        baseUrl: baseUrl(source, "OPENROUTER_BASE_URL", undefined, ctx),
        appUrl: str(source, "OPENROUTER_APP_URL") || undefined,
        appName: str(source, "OPENROUTER_APP_NAME") || undefined
      }),
      unorouter: Object.freeze({
        apiKey: str(source, "UNOROUTER_API_KEY"),
        baseUrl: baseUrl(source, "UNOROUTER_BASE_URL", "https://api.unorouter.com/v1", ctx)
      }),
      cloudflare: Object.freeze({
        accountId: cloudflareAccountId,
        apiToken: str(source, "CLOUDFLARE_API_TOKEN"),
        baseUrl: baseUrl(source, "CLOUDFLARE_BASE_URL", undefined, ctx),
        gatewayId: gatewayId || undefined
      })
    }),
    executor: Object.freeze(executor),
    breaker: Object.freeze({
      failureThreshold: int(source, "AI_BREAKER_FAILURE_THRESHOLD", 5, { min: 1, max: 50 }),
      cooldownMs: int(source, "AI_BREAKER_COOLDOWN_MS", 30_000, { min: 100, max: 3_600_000 })
    }),
    usage: Object.freeze({
      retentionDays: int(source, "AI_USAGE_RETENTION_DAYS", 365, { min: 0, max: 3650 }),
      limits: Object.freeze({
        dailyTokens: int(source, "AI_USER_DAILY_TOKEN_LIMIT", 0, { min: 0, max: 1_000_000_000 }),
        monthlyTokens: int(source, "AI_USER_MONTHLY_TOKEN_LIMIT", 0, { min: 0, max: 100_000_000_000 }),
        monthlySpendUsd: dec(source, "AI_USER_MONTHLY_SPEND_LIMIT_USD", 0, { min: 0, max: 1_000_000 })
      })
    }),
    routing: Object.freeze(models.routing),
    freeOnly: Object.freeze(models.freeOnly),
    customProviders: Object.freeze(customProviders),
    models: Object.freeze({
      allowlist: Object.freeze(models.allowlist),
      blocklist: Object.freeze(models.blocklist),
      defaults: models.defaults,
      configured: Object.freeze(models.models)
    }),
    warnings: Object.freeze(warnings)
  });
}

// The only representation of the config that is safe to log or return from an API.
export function describeAiConfig(config) {
  return {
    requestTimeoutMs: config.requestTimeoutMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
    modelDiscoveryIntervalMs: config.modelDiscoveryIntervalMs,
    discoverOnStart: config.discoverOnStart,
    freeOnlyMode: config.freeOnlyMode,
    providers: {
      groq: { configured: Boolean(config.providers.groq.apiKey) },
      gemini: { configured: Boolean(config.providers.gemini.apiKey) },
      openrouter: { configured: Boolean(config.providers.openrouter.apiKey) },
      unorouter: { configured: Boolean(config.providers.unorouter.apiKey) },
      cloudflare: { configured: Boolean(config.providers.cloudflare.accountId && config.providers.cloudflare.apiToken) }
    },
    customProviders: config.customProviders.map((p) => ({ id: p.id, baseUrl: p.baseUrl })),
    routing: { providerPriority: config.routing.providerPriority, modelPriority: config.routing.modelPriority },
    freeOnly: { ...config.freeOnly },
    retry: { ...config.executor },
    breaker: { ...config.breaker },
    usage: { retentionDays: config.usage.retentionDays, limits: { ...config.usage.limits } },
    configuredModelCount: config.models.configured.length,
    allowlist: config.models.allowlist,
    blocklist: config.models.blocklist
  };
}
