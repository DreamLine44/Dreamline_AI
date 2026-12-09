import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "./providerHttp.js";

const QUERY_MAX = 500;
const SOURCE_MAX = 5;
const CONTENT_MAX = 1200;

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export class ExaSearchService {
  id = "exa";
  displayName = "Exa";

  constructor({ apiKey = "", fetchImpl = globalThis.fetch, timeoutMs = 8_000 } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async search(query, { signal } = {}) {
    if (!this.configured) {
      throw new AppError("Exa search is not configured. Add EXA_API_KEY to the server environment.", 503, "EXA_SEARCH_UNAVAILABLE");
    }
    if (typeof query !== "string" || !query.trim() || query.trim().length > QUERY_MAX) {
      throw new AppError(`Search query must be between 1 and ${QUERY_MAX} characters.`, 400, "INVALID_RESEARCH_QUERY");
    }

    const payload = await fetchProviderJson({
      url: "https://api.exa.ai/search",
      options: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          query: query.trim(),
          type: "lite",
          numResults: SOURCE_MAX,
          contents: { highlights: true }
        })
      },
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      signal,
      providerName: "Exa",
      mapHttpError: (status) => {
        if (status === 401 || status === 403) return new AppError("The Exa API key was rejected. Check EXA_API_KEY.", 502, "EXA_AUTH_FAILED");
        if (status === 402) return new AppError("Exa credits or a usage budget have been exhausted.", 429, "EXA_QUOTA_EXCEEDED");
        if (status === 429) return new AppError("Exa rate-limited the search request. Please try again later.", 429, "EXA_RATE_LIMITED");
        return new AppError("Exa could not process the search request.", 502, "EXA_SEARCH_FAILED");
      }
    });

    if (!Array.isArray(payload?.results)) {
      throw new AppError("Exa returned an invalid search response.", 502, "WEB_SEARCH_INVALID_RESPONSE");
    }
    const sources = payload.results.slice(0, SOURCE_MAX).flatMap((result) => {
      const url = safeHttpsUrl(result?.url);
      if (!url || typeof result?.title !== "string") return [];
      const content = Array.isArray(result.highlights)
        ? result.highlights.filter((highlight) => typeof highlight === "string").join("\n")
        : "";
      return [{
        title: result.title.slice(0, 240),
        url,
        content: content.slice(0, CONTENT_MAX),
        ...(typeof result.publishedDate === "string" ? { publishedAt: result.publishedDate } : {})
      }];
    });
    return { query: query.trim(), sources };
  }
}
