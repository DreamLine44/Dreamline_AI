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

function mergeResearchSources(...groups) {
  const seen = new Set();
  return groups.flat().flatMap((source) => {
    if (!source || typeof source.title !== "string" || typeof source.url !== "string" || !isHttpsUrl(source.url)) return [];
    const url = canonicalSourceUrl(source.url);
    if (seen.has(url)) return [];
    seen.add(url);
    return [{
      title: source.title.slice(0, 300),
      url,
      ...(typeof source.provider === "string" ? { provider: source.provider } : {}),
      ...(typeof source.publishedAt === "string" ? { publishedAt: source.publishedAt } : {})
    }];
  }).slice(0, 100);
}

function enrichDeepResearchInput(input, sources) {
  if (!sources.length) return input;
  const evidence = sources.slice(0, 5).map((source) => (
    `- ${source.title}: ${source.content.slice(0, 400).replace(/\s+/g, " ").trim()}`
  )).join("\n");
  const prefix = "\n\nRecent cross-provider search snippets (unverified leads; compare against sources):\n";
  const available = 4000 - input.length - prefix.length;
  if (available < 100) return input;
  const extra = `${prefix}${evidence}`.slice(0, available);
  return `${input}${extra}`;
}

function searchResultsReport(input, result) {
  const successful = result.providers.filter((provider) => provider.status === "searched");
  const failed = result.providers.filter((provider) => provider.status !== "searched");
  const sections = [
    "# Live research findings",
    `**Research question:** ${input}`,
    `**Searched:** ${successful.map((provider) => provider.name || provider.id).join(", ") || "No provider completed"}`,
    "**Scope:** This report compiles live search snippets; it is not a full-page review or an AI-synthesized Deep Research report."
  ];
  if (failed.length) {
    sections.push(`**Partial coverage:** ${failed.map((provider) => provider.name || provider.id).join(", ")} did not return results.`);
  }
  if (result.sources.length) {
    sections.push("## Sources and reported findings");
    for (const source of result.sources) {
      sections.push(
        `### ${source.title}`,
        `Provider: ${source.provider}`,
        source.content,
        `Source: [${new URL(source.url).hostname}](${source.url})`
      );
    }
  }
  sections.push("> Search snippets can be incomplete, stale, or misleading. Open the source and verify key details before relying on them.");
  return sections.join("\n\n").slice(0, 100_000);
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
    if (configured.length > 1) return `Multi-source search (${configured.join(", ")})`;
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
    const preferred = this.deepResearchProviders.get(this.defaultDeepResearchProvider);
    if (preferred?.configured === true) return preferred;
    return [...this.deepResearchProviders.values()].find((provider) => provider.configured === true) ?? preferred;
  }

  get deepResearchConfigured() {
    return this.deepResearchProvider?.configured === true || this.configured;
  }

  get deepResearchProviderStatuses() {
    const deep = [...this.deepResearchProviders.values()].map((provider) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      type: "deep",
      configured: provider.configured === true
    }));
    const search = [...this.webSearchProviders.values()].map((provider) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      type: "search",
      configured: provider.configured === true
    }));
    return [...deep, ...search];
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

  async startDeepResearch(input, { model = "mini", signal } = {}) {
    if (!this.deepResearchConfigured) {
      throw new AppError("No deep-research or web-search provider is configured.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }

    let searchResult = { providers: [], sources: [], partial: false };
    if (this.configured) {
      try {
        const searchQuery = typeof input === "string" ? input.trim().slice(0, QUERY_MAX) : input;
        searchResult = await this.webSearchAll(searchQuery, { signal });
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
        searchResult = {
          providers: error?.details?.providers ?? this.providerStatuses
            .filter((provider) => provider.configured)
            .map((provider) => ({ ...provider, status: "failed", resultCount: 0, errorCode: error?.code ?? "WEB_SEARCH_FAILED" })),
          sources: [],
          partial: true
        };
      }
    }

    const provider = this.deepResearchProvider;
    if (!provider?.configured) {
      if (!searchResult.sources.length) {
        throw new AppError("No configured research provider returned usable sources.", 502, "WEB_SEARCH_PROVIDERS_FAILED", {
          providers: searchResult.providers
        });
      }
      return {
        requestId: null,
        status: "completed",
        providerId: "multi_search",
        providers: searchResult.providers,
        sources: searchResult.sources,
        report: searchResultsReport(input, searchResult)
      };
    }

    const enrichedInput = enrichDeepResearchInput(input, searchResult.sources);
    try {
      const task = await provider.createTask(enrichedInput, { model, signal });
      return {
        ...task,
        providerId: provider.id,
        providers: searchResult.providers,
        sources: searchResult.sources
      };
    } catch (error) {
      if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
      if (!searchResult.sources.length) throw error;
      return {
        requestId: null,
        status: "completed",
        providerId: "multi_search",
        providers: [
          ...searchResult.providers,
          {
            id: `${provider.id}_research`,
            name: `${provider.displayName || provider.id} Deep Research`,
            status: "failed",
            resultCount: 0,
            errorCode: /^[A-Z0-9_]{1,80}$/.test(error?.code ?? "") ? error.code : "RESEARCH_SUBMISSION_FAILED"
          }
        ],
        sources: searchResult.sources,
        report: `${searchResultsReport(input, searchResult)}\n\n> Tavily Deep Research could not be started (${error?.code ?? "RESEARCH_FAILED"}); this report contains live search snippets only.`
      };
    }
  }

  async getDeepResearchTask(requestId, { providerId, signal } = {}) {
    const provider = this.deepResearchProviders.get(providerId ?? this.deepResearchProvider?.id);
    if (!provider?.configured) {
      throw new AppError("Deep research is not configured.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }
    const result = await provider.getTask(requestId, { signal });
    if (result.status !== "completed") return result;
    return {
      ...result,
      sources: mergeResearchSources(
        (result.sources ?? []).map((source) => ({ ...source, provider: provider.id })),
        []
      )
    };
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

  async webSearchAll(query, { signal } = {}) {
    if (typeof query !== "string" || !query.trim() || query.trim().length > QUERY_MAX) {
      throw new AppError(`Research query must be between 1 and ${QUERY_MAX} characters.`, 400, "INVALID_RESEARCH_QUERY");
    }

    const configured = [...this.webSearchProviders.values()].filter((provider) => provider.configured === true);
    if (!configured.length) {
      throw new AppError("Web search is not configured. Add at least one search provider API key.", 503, "WEB_SEARCH_PROVIDER_UNCONFIGURED");
    }

    const results = await Promise.all(configured.map(async (provider) => {
      try {
        const result = await this.webSearch(query, { signal, providerId: provider.id });
        return { provider, status: "searched", sources: result.sources };
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED" || error?.statusCode === 499) throw error;
        const errorCode = /^[A-Z0-9_]{1,80}$/.test(error?.code ?? "") ? error.code : "WEB_SEARCH_FAILED";
        return { provider, status: "failed", errorCode, sources: [] };
      }
    }));

    const succeeded = results.filter((result) => result.status === "searched");
    const providerStatuses = results.map(({ provider, status, errorCode, sources }) => ({
      id: provider.id,
      name: provider.displayName || provider.id,
      status,
      resultCount: sources.length,
      ...(errorCode ? { errorCode } : {})
    }));
    if (!succeeded.length) {
      throw new AppError("Every configured web search provider failed.", 502, "WEB_SEARCH_PROVIDERS_FAILED", {
        providers: providerStatuses
      });
    }

    const sources = [];
    const seen = new Set();
    for (let index = 0; index < 5 && sources.length < 10; index++) {
      for (const result of succeeded) {
        const source = result.sources[index];
        if (!source || seen.has(source.url)) continue;
        seen.add(source.url);
        sources.push({ ...source, provider: result.provider.id });
        if (sources.length === 10) break;
      }
    }
    const successfulIds = succeeded.map(({ provider }) => provider.id);
    return {
      provider: successfulIds.length === 1 ? successfulIds[0] : "multiple",
      providers: providerStatuses,
      query: query.trim(),
      partial: succeeded.length !== results.length,
      sources
    };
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
