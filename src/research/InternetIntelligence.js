import { AppError } from "../core/errors/AppError.js";

const QUERY_MAX = 500;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{1,31}$/;
const SEARCH_FAILURE_COOLDOWN_MS = 30_000;
const SEARCH_QUOTA_COOLDOWN_MS = 5 * 60_000;
const SEARCH_AUTH_COOLDOWN_MS = 60 * 60_000;

function isHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function canonicalSourceUrl(value) {
  const url = new URL(value);
  url.hash = "";
  return url.href;
}

function safePublishedAt(value) {
  if (typeof value !== "string" || value.length > 80) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function normalizeSources(sources) {
  const seen = new Set();
  return sources.flatMap((source) => {
    if (
      !source ||
      typeof source.title !== "string" ||
      typeof source.url !== "string" ||
      !isHttpsUrl(source.url) ||
      typeof source.content !== "string" ||
      !source.content.trim()
    ) return [];
    const url = canonicalSourceUrl(source.url);
    if (seen.has(url)) return [];
    seen.add(url);
    const publishedAt = safePublishedAt(source.publishedAt);
    return [{
      title: source.title.slice(0, 240),
      url,
      content: source.content.slice(0, 1200),
      ...(publishedAt ? { publishedAt } : {})
    }];
  }).slice(0, 5);
}

export class InternetIntelligenceService {
  constructor({
    webSearchProviders = [],
    defaultWebSearchProvider = "tavily",
    semanticSearchProvider = null,
    websiteExtractionProviders = [],
    defaultWebsiteExtractionProvider = null,
    deepResearchProviders = [],
    defaultDeepResearchProvider = "tavily",
    now = () => Date.now(),
    logger = { warn() {} }
  } = {}) {
    this.webSearchProviders = new Map();
    for (const provider of webSearchProviders) {
      if (!provider || !PROVIDER_ID.test(provider.id ?? "") || typeof provider.search !== "function") {
        throw new TypeError("Web search providers must have a valid id and a search function.");
      }
      if (this.webSearchProviders.has(provider.id)) {
        throw new TypeError(`Web search provider "${provider.id}" is registered more than once.`);
      }
      this.webSearchProviders.set(provider.id, provider);
    }

    if (!this.webSearchProviders.has(defaultWebSearchProvider)) {
      throw new TypeError(`Default web search provider "${defaultWebSearchProvider}" is not registered.`);
    }
    this.defaultWebSearchProvider = defaultWebSearchProvider;
    this.now = now;
    this.logger = logger;
    this.searchCooldowns = new Map();
    this.nextWebSearchIndex = [...this.webSearchProviders.keys()].indexOf(defaultWebSearchProvider);
    if (semanticSearchProvider && !this.webSearchProviders.has(semanticSearchProvider)) {
      throw new TypeError(`Semantic search provider "${semanticSearchProvider}" is not registered.`);
    }
    this.semanticSearchProvider = semanticSearchProvider;

    this.websiteExtractionProviders = new Map();
    this.websiteExtractionCooldowns = new Map();
    for (const provider of websiteExtractionProviders) {
      if (!provider || !PROVIDER_ID.test(provider.id ?? "") || typeof provider.extractWebsite !== "function") {
        throw new TypeError("Website extraction providers must have a valid id and an extractWebsite function.");
      }
      if (this.websiteExtractionProviders.has(provider.id)) {
        throw new TypeError(`Website extraction provider "${provider.id}" is registered more than once.`);
      }
      this.websiteExtractionProviders.set(provider.id, provider);
    }
    if (defaultWebsiteExtractionProvider && !this.websiteExtractionProviders.has(defaultWebsiteExtractionProvider)) {
      throw new TypeError(`Default website extraction provider "${defaultWebsiteExtractionProvider}" is not registered.`);
    }
    this.defaultWebsiteExtractionProvider = defaultWebsiteExtractionProvider;

    this.deepResearchProviders = new Map();
    for (const provider of deepResearchProviders) {
      if (
        !provider
        || !PROVIDER_ID.test(provider.id ?? "")
        || typeof provider.createTask !== "function"
        || typeof provider.getTask !== "function"
      ) {
        throw new TypeError("Deep research providers must have a valid id, createTask, and getTask functions.");
      }
      if (this.deepResearchProviders.has(provider.id)) {
        throw new TypeError(`Deep research provider "${provider.id}" is registered more than once.`);
      }
      this.deepResearchProviders.set(provider.id, provider);
    }
    if (this.deepResearchProviders.size && !this.deepResearchProviders.has(defaultDeepResearchProvider)) {
      throw new TypeError(`Default deep research provider "${defaultDeepResearchProvider}" is not registered.`);
    }
    this.defaultDeepResearchProvider = this.deepResearchProviders.size ? defaultDeepResearchProvider : null;
  }

  get defaultProvider() {
    return this.webSearchProviders.get(this.defaultWebSearchProvider);
  }

  get configured() {
    return [...this.webSearchProviders.values()].some((provider) => provider.configured === true);
  }

  get providerName() {
    const configured = [...this.webSearchProviders.values()]
      .filter((provider) => provider.configured === true)
      .map((provider) => provider.displayName || provider.id);
    if (configured.length > 1) return `Automatic search (${configured.join(", ")})`;
    return configured[0] ?? this.defaultProvider.displayName ?? this.defaultProvider.id;
  }

  get providerStatuses() {
    return [...this.webSearchProviders.values()].map((provider) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      configured: provider.configured === true
    }));
  }

  get deepResearchProvider() {
    return this.deepResearchProviders.get(this.defaultDeepResearchProvider);
  }

  get deepResearchConfigured() {
    return this.deepResearchProvider?.configured === true;
  }

  get websiteExtractionProvider() {
    const preferred = this.websiteExtractionProviders.get(this.defaultWebsiteExtractionProvider);
    if (preferred?.configured === true) return preferred;
    return [...this.websiteExtractionProviders.values()].find((provider) => provider.configured === true) ?? preferred ?? null;
  }

  get websiteExtractionConfigured() {
    return [...this.websiteExtractionProviders.values()].some((provider) => provider.configured === true);
  }

  get websiteExtractionStatuses() {
    return [...this.websiteExtractionProviders.values()].map((provider) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      configured: provider.configured === true
    }));
  }

  async startDeepResearch(input, options) {
    if (!this.deepResearchProvider) {
      throw new AppError("Deep research is not configured.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }
    return this.deepResearchProvider.createTask(input, options);
  }

  async getDeepResearchTask(requestId, options) {
    if (!this.deepResearchProvider) {
      throw new AppError("Deep research is not configured.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }
    return this.deepResearchProvider.getTask(requestId, options);
  }

  async webSearch(query, { signal, providerId } = {}) {
    if (typeof query !== "string" || !query.trim() || query.trim().length > QUERY_MAX) {
      throw new AppError(`Research query must be between 1 and ${QUERY_MAX} characters.`, 400, "INVALID_RESEARCH_QUERY");
    }

    const explicitProvider = providerId !== undefined;
    const providers = this.#searchCandidates(providerId);
    let lastError;
    let emptyResult;
    for (const provider of providers) {
      try {
        const result = await provider.search(query.trim(), { signal });
        if (
          !result
          || typeof result.query !== "string"
          || !Array.isArray(result.sources)
          || result.sources.some((source) => (
            !source
            || typeof source.title !== "string"
            || typeof source.url !== "string"
            || !isHttpsUrl(source.url)
            || typeof source.content !== "string"
          ))
        ) {
          throw new AppError("The web search provider returned an invalid response.", 502, "WEB_SEARCH_INVALID_RESPONSE");
        }

        const sources = normalizeSources(result.sources);
        const normalized = { provider: provider.id, query: result.query, sources };
        if (!sources.length && !explicitProvider) {
          emptyResult = normalized;
          continue;
        }
        this.searchCooldowns.delete(provider.id);
        if (!explicitProvider) this.#advanceSearchCursor(provider.id);
        return normalized;
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) {
          throw error;
        }
        const cooldownMs = this.#searchCooldownMs(error);
        if (cooldownMs > 0) {
          this.searchCooldowns.set(provider.id, this.now() + cooldownMs);
          const nextProvider = providers[providers.indexOf(provider) + 1];
          this.logger.warn("web_search_provider_failed", {
            providerId: provider.id,
            errorCode: error?.code ?? "WEB_SEARCH_FAILED",
            cooldownMs,
            fallbackProviderId: nextProvider?.id
          });
        }
        if (explicitProvider || cooldownMs === 0) throw error;
        lastError = error;
      }
    }

    if (emptyResult) {
      if (!explicitProvider) this.#advanceSearchCursor(emptyResult.provider);
      return emptyResult;
    }
    if (lastError) throw lastError;
    throw new AppError("No configured web search provider could complete the request.", 503, "WEB_SEARCH_PROVIDERS_UNAVAILABLE");
  }

  #searchCandidates(providerId) {
    if (providerId !== undefined) {
      const provider = this.webSearchProviders.get(providerId);
      if (!provider) {
        throw new AppError("The requested web search provider is not available.", 400, "WEB_SEARCH_PROVIDER_UNAVAILABLE");
      }
      if (provider.configured !== true) {
        throw new AppError(`${provider.displayName || provider.id} is not configured.`, 503, "WEB_SEARCH_PROVIDER_UNCONFIGURED");
      }
      const retryAt = this.searchCooldowns.get(provider.id);
      if (retryAt > this.now()) {
        throw new AppError("The selected web search provider is temporarily unavailable.", 503, "WEB_SEARCH_PROVIDER_COOLDOWN", {
          retryAt: new Date(retryAt).toISOString()
        });
      }
      this.searchCooldowns.delete(provider.id);
      return [provider];
    }

    const allProviders = [...this.webSearchProviders.values()];
    const configured = allProviders.filter((provider) => provider.configured === true);
    if (!configured.length) {
      throw new AppError("Web search is not configured. Add at least one search provider API key.", 503, "WEB_SEARCH_PROVIDER_UNCONFIGURED");
    }
    const start = Math.max(0, this.nextWebSearchIndex) % allProviders.length;
    const ordered = allProviders.slice(start).concat(allProviders.slice(0, start));
    const available = ordered.filter((provider) => {
      const retryAt = this.searchCooldowns.get(provider.id);
      if (!retryAt) return provider.configured === true;
      if (retryAt <= this.now()) {
        this.searchCooldowns.delete(provider.id);
        return provider.configured === true;
      }
      return false;
    });
    if (available.length) return available;

    const retryAt = Math.min(...configured.map((provider) => this.searchCooldowns.get(provider.id) ?? Infinity));
    throw new AppError("All configured web search providers are temporarily unavailable.", 503, "WEB_SEARCH_PROVIDERS_COOLDOWN", {
      retryAt: Number.isFinite(retryAt) ? new Date(retryAt).toISOString() : undefined
    });
  }

  #advanceSearchCursor(providerId) {
    const providerIds = [...this.webSearchProviders.keys()];
    const index = providerIds.indexOf(providerId);
    if (index !== -1) this.nextWebSearchIndex = (index + 1) % providerIds.length;
  }

  #searchCooldownMs(error) {
    const code = String(error?.code ?? "").toUpperCase();
    const status = error?.statusCode;
    if (status === 400 || code === "INVALID_RESEARCH_QUERY") return 0;
    if (status === 402 || status === 429 || /QUOTA|RATE_LIMIT/.test(code)) return SEARCH_QUOTA_COOLDOWN_MS;
    if (/AUTH/.test(code)) return SEARCH_AUTH_COOLDOWN_MS;
    if (!Number.isInteger(status) || status >= 500) return SEARCH_FAILURE_COOLDOWN_MS;
    return 0;
  }

  async semanticSearch(query, options = {}) {
    if (!this.semanticSearchProvider) {
      throw new AppError("Semantic search is not configured.", 503, "SEMANTIC_SEARCH_UNAVAILABLE");
    }
    return this.webSearch(query, { ...options, providerId: this.semanticSearchProvider });
  }

  async extractWebsite(url, { signal, providerId } = {}) {
    const isPdf = typeof url === "string" && /\.pdf(?:$|[?#])/i.test(url);
    const explicitProvider = providerId !== undefined;
    const preferredProviderId = providerId ?? (
      isPdf && this.websiteExtractionProviders.get("jina")?.configured === true
        ? "jina"
        : this.defaultWebsiteExtractionProvider
    );
    const preferredProvider = this.websiteExtractionProviders.get(preferredProviderId);
    if (!preferredProvider) {
      throw new AppError("The requested website extraction provider is not available.", 400, "WEBSITE_EXTRACTION_PROVIDER_UNAVAILABLE");
    }

    const allProviders = [...this.websiteExtractionProviders.values()];
    const ordered = [
      preferredProvider,
      ...allProviders.filter((candidate) => candidate.id !== preferredProvider.id)
    ];
    const configured = explicitProvider
      ? [preferredProvider].filter((candidate) => candidate.configured === true)
      : ordered.filter((candidate) => candidate.configured === true);
    if (!configured.length) {
      throw new AppError(`${preferredProvider.displayName || preferredProvider.id} is not configured.`, 503, "WEBSITE_EXTRACTION_UNAVAILABLE");
    }

    const available = configured.filter((candidate) => {
      const retryAt = this.websiteExtractionCooldowns.get(candidate.id);
      if (!retryAt) return true;
      if (retryAt <= this.now()) {
        this.websiteExtractionCooldowns.delete(candidate.id);
        return true;
      }
      return false;
    });
    if (!available.length) {
      const retryAt = Math.min(...configured.map((candidate) => this.websiteExtractionCooldowns.get(candidate.id) ?? Infinity));
      throw new AppError("All configured website extraction providers are temporarily unavailable.", 503, "WEBSITE_EXTRACTION_PROVIDERS_COOLDOWN", {
        retryAt: Number.isFinite(retryAt) ? new Date(retryAt).toISOString() : undefined
      });
    }

    let lastError;
    for (const provider of available) {
      try {
        const result = await provider.extractWebsite(url, { signal });
        if (
          !result ||
          result.provider !== provider.id ||
          !result.source ||
          typeof result.source.url !== "string" ||
          !isHttpsUrl(result.source.url) ||
          typeof result.content !== "string" ||
          !result.content.trim() ||
          typeof result.extractedAt !== "string"
        ) {
          throw new AppError("The website extraction provider returned an invalid response.", 502, "WEBSITE_EXTRACTION_INVALID_RESPONSE");
        }
        this.websiteExtractionCooldowns.delete(provider.id);
        return result;
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
        const cooldownMs = this.#searchCooldownMs(error);
        if (explicitProvider || cooldownMs === 0) throw error;
        this.websiteExtractionCooldowns.set(provider.id, this.now() + cooldownMs);
        const nextProvider = available[available.indexOf(provider) + 1];
        this.logger.warn("website_extraction_provider_failed", {
          providerId: provider.id,
          errorCode: error?.code ?? "WEBSITE_EXTRACTION_FAILED",
          cooldownMs,
          fallbackProviderId: nextProvider?.id
        });
        lastError = error;
      }
    }
    throw lastError ?? new AppError("No configured website extraction provider could complete the request.", 503, "WEBSITE_EXTRACTION_PROVIDERS_UNAVAILABLE");
  }
}
