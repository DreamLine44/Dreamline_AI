const DEFAULT_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

export const GEMINI_PRICING_URL = "https://aistudio.google.com/docs/pricing.md";
export const CLOUDFLARE_PRICING_URL = "https://developers.cloudflare.com/workers-ai/platform/pricing/";

const SOURCES = Object.freeze({
  gemini: GEMINI_PRICING_URL,
  cloudflare: CLOUDFLARE_PRICING_URL
});

function tableRowValue(text, label) {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim().replace(/^\*\s*/, "").startsWith(label));
  if (index < 0) return undefined;
  for (let i = index + 1; i < lines.length; i += 1) {
    const match = /^\s*\*\s*(.+?)\s*$/.exec(lines[i]);
    if (match) return match[1].trim();
  }
  return undefined;
}

export function parseGeminiFreeModels(markdown) {
  const free = new Set();
  if (typeof markdown !== "string" || !markdown.includes("Gemini Developer API pricing")) return free;

  const sections = markdown.split(/^## /m).slice(1);
  for (const section of sections) {
    const id = /\{% id="([^"]+)" %\}/.exec(section)?.[1];
    if (!id || (!/^gemini-/i.test(id) && id !== "gemma-4")) continue;
    const standard = /\{% tab title="Standard" %\}([\s\S]*?)\{% \/tab %\}/.exec(section)?.[1] ?? section;
    const input = tableRowValue(standard, "Input price");
    const output = tableRowValue(standard, "Output price");
    if (input === "Free of charge" && output === "Free of charge") free.add(id);
  }
  return free;
}

export function parseCloudflareFreeModels(markdown) {
  const free = new Set();
  if (typeof markdown !== "string" || !markdown.includes("10,000 Neurons per day")) return free;

  const llmSection = /## LLM model pricing([\s\S]*?)## Embeddings model pricing/.exec(markdown)?.[1];
  if (!llmSection) return free;
  const modelIds = new Set([...llmSection.matchAll(/@cf\/[a-z0-9._-]+\/[a-z0-9._-]+/gi)].map((m) => m[0]));
  if (!modelIds.size) return free;

  const paidStart = markdown.indexOf("Some models require a paid billing method");
  const paidEnd = markdown.indexOf("You can access these models", paidStart);
  const paidSection = paidStart >= 0 ? markdown.slice(paidStart, paidEnd >= 0 ? paidEnd : undefined) : "";
  const paid = new Set([...paidSection.matchAll(/@cf\/[a-z0-9._-]+\/[a-z0-9._-]+/gi)].map((m) => m[0].replace(/\.$/, "")));
  for (const id of modelIds) if (!paid.has(id)) free.add(id);
  return free;
}

export class FreeModelCatalog {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS,
    minFreeModels = { gemini: 5, cloudflare: 10 },
    now = () => Date.now(),
    logger = { info() {}, warn() {}, error() {}, debug() {} }
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.refreshIntervalMs = refreshIntervalMs;
    this.maxStaleMs = Math.max(refreshIntervalMs * 4, 24 * 60 * 60 * 1000);
    this.minFreeModels = minFreeModels;
    this.now = now;
    this.logger = logger;
    this.#cache = new Map();
    this.#timer = undefined;
    this.#refreshInFlight = undefined;
    this.#refreshInFlightIds = new Set();
  }

  #cache;
  #timer;
  #refreshInFlight;
  #refreshInFlightIds;
  #loopActive = false;
  #loopGeneration = 0;

  async #fetchText(url, signal) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { accept: "text/markdown" },
      signal: combined
    });
    if (!response?.ok) throw new Error(`Official pricing catalog returned HTTP ${response?.status ?? "unknown"}.`);
    return response.text();
  }

  async #refreshProvider(providerId, signal) {
    const previous = this.#cache.get(providerId);
    try {
      const markdown = await this.#fetchText(SOURCES[providerId], signal);
      const free = providerId === "gemini" ? parseGeminiFreeModels(markdown) : parseCloudflareFreeModels(markdown);
      const minimum = this.minFreeModels[providerId] ?? 1;
      if (free.size < minimum) throw new Error(`Official pricing catalog contained only ${free.size} verified free ${providerId} models; ${minimum} required.`);
      const at = this.now();
      this.#cache.set(providerId, {
        state: "ok",
        free,
        source: SOURCES[providerId],
        lastRefreshAt: at,
        lastOkAt: at,
        lastError: undefined
      });
      this.logger.info("free_model_catalog_refreshed", { providerId, models: free.size });
      return { providerId, ok: true, count: free.size };
    } catch (error) {
      const at = this.now();
      this.#cache.set(providerId, {
        ...(previous ?? {}),
        state: previous ? "stale" : "failed",
        source: SOURCES[providerId],
        lastRefreshAt: at,
        lastOkAt: previous?.lastOkAt,
        lastError: error?.name === "AbortError" ? "timeout" : error?.message ?? "unknown"
      });
      this.logger.warn("free_model_catalog_refresh_failed", { providerId, error: error?.message });
      return { providerId, ok: false, error: error?.message ?? "unknown" };
    }
  }

  async refresh({ providerIds = ["gemini", "cloudflare"], signal } = {}) {
    const ids = [...new Set(providerIds)];
    if (this.#refreshInFlight) {
      const missing = ids.filter((providerId) => !this.#refreshInFlightIds.has(providerId));
      if (!missing.length) return this.#refreshInFlight;
      const completed = await this.#refreshInFlight;
      const additional = await this.refresh({ providerIds: missing, signal });
      return [...completed, ...additional];
    }
    this.#refreshInFlightIds = new Set(ids);
    this.#refreshInFlight = Promise.all(ids.map((providerId) => this.#refreshProvider(providerId, signal)));
    try {
      return await this.#refreshInFlight;
    } finally {
      this.#refreshInFlight = undefined;
      this.#refreshInFlightIds = new Set();
    }
  }

  isFree(providerId, modelId) {
    const entry = this.#cache.get(providerId);
    if (!entry || !["ok", "stale"].includes(entry.state)) return false;
    if (entry.state === "stale" && Number.isFinite(entry.lastOkAt) && this.now() - entry.lastOkAt > this.maxStaleMs) return false;
    if (entry.free?.has(modelId)) return true;
    return providerId === "gemini" && entry.free?.has("gemma-4") && modelId.startsWith("gemma-4-");
  }

  describe() {
    const providers = {};
    for (const providerId of Object.keys(SOURCES)) {
      const entry = this.#cache.get(providerId);
      providers[providerId] = entry
        ? {
            state: entry.state,
            freeModelCount: entry.free?.size ?? 0,
            source: entry.source,
            lastRefreshAt: entry.lastRefreshAt ? new Date(entry.lastRefreshAt).toISOString() : undefined,
            lastOkAt: entry.lastOkAt ? new Date(entry.lastOkAt).toISOString() : undefined,
            lastError: entry.lastError
          }
        : { state: "never", source: SOURCES[providerId], freeModelCount: 0 };
    }
    return { providers, refreshIntervalMs: this.refreshIntervalMs, maxStaleMs: this.maxStaleMs, minFreeModels: { ...this.minFreeModels } };
  }

  start({ signal, providerIds = ["gemini", "cloudflare"] } = {}) {
    if (this.#loopActive) return;
    this.#loopActive = true;
    const generation = ++this.#loopGeneration;
    const run = async () => {
      if (!this.#loopActive || generation !== this.#loopGeneration) return;
      let delay = Math.min(this.refreshIntervalMs, 5 * 60 * 1000);
      try {
        const results = await this.refresh({ providerIds, signal });
        if (results.every((result) => result.ok)) delay = this.refreshIntervalMs;
      } catch (error) {
        this.logger.warn("free_model_catalog_refresh_crashed", { error: error?.message });
      }
      if (signal?.aborted || !this.#loopActive || generation !== this.#loopGeneration) return;
      this.#timer = setTimeout(run, delay);
      this.#timer.unref?.();
    };
    void run();
  }

  stop() {
    this.#loopActive = false;
    this.#loopGeneration += 1;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
