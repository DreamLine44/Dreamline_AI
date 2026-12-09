import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "./providerHttp.js";

const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const QUERY_MAX = 500;
const SOURCE_MAX = 5;
const CONTENT_MAX = 1200;

function safeSourceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export class TavilySearchService {
  id = "tavily";
  displayName = "Tavily Search";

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
      throw new AppError("Web research is not configured. Add TAVILY_API_KEY to the server environment.", 503, "RESEARCH_UNAVAILABLE");
    }
    if (typeof query !== "string" || !query.trim() || query.trim().length > QUERY_MAX) {
      throw new AppError(`Research query must be between 1 and ${QUERY_MAX} characters.`, 400, "INVALID_RESEARCH_QUERY");
    }

    let payload;
    try {
      payload = await fetchProviderJson({
        url: TAVILY_SEARCH_URL,
        options: {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`
          },
          body: JSON.stringify({
            query: query.trim(),
            search_depth: "basic",
            max_results: SOURCE_MAX,
            include_answer: false,
            include_raw_content: false
          })
        },
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
        signal,
        providerName: "Tavily Search",
        mapHttpError: (status) => {
          if (status === 401 || status === 403) {
            return new AppError("The Tavily API key was rejected. Check TAVILY_API_KEY.", 502, "RESEARCH_AUTH_FAILED");
          }
          if (status === 429 || status === 402) {
            return new AppError("The Tavily free research quota or rate limit was reached. Check your account or try again after it resets.", 429, "RESEARCH_QUOTA_EXCEEDED");
          }
          return new AppError("The web research service returned an error. Please try again.", 502, "RESEARCH_FAILED");
        }
      });
    } catch (error) {
      if (error?.code === "WEB_SEARCH_TIMEOUT") {
        throw new AppError("Web research timed out. Please try again.", 504, "RESEARCH_TIMEOUT");
      }
      if (error?.code === "WEB_SEARCH_FAILED") {
        throw new AppError("The web research service could not be reached. Please try again.", 502, "RESEARCH_FAILED");
      }
      if (error?.code === "WEB_SEARCH_INVALID_RESPONSE") {
        throw new AppError("The web research service returned an invalid response.", 502, "RESEARCH_INVALID_RESPONSE");
      }
      if (signal?.aborted) throw new AppError("Web research was cancelled.", 499, "REQUEST_CANCELLED");
      throw error;
    }

    if (!Array.isArray(payload?.results)) {
      throw new AppError("The web research service returned an invalid response.", 502, "RESEARCH_INVALID_RESPONSE");
    }
    const sources = payload.results.slice(0, SOURCE_MAX).flatMap((entry) => {
      const url = safeSourceUrl(entry?.url);
      if (!url || typeof entry?.title !== "string") return [];
      return [{
        title: entry.title.slice(0, 240),
        url,
        content: typeof entry.content === "string" ? entry.content.slice(0, CONTENT_MAX) : "",
        ...(typeof entry.published_date === "string" ? { publishedAt: entry.published_date } : {})
      }];
    });
    return { query: query.trim(), sources };
  }
}
