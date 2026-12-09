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

export class BraveSearchService {
  id = "brave";
  displayName = "Brave Search";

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
      throw new AppError("Brave Search is not configured. Add BRAVE_SEARCH_API_KEY to the server environment.", 503, "BRAVE_SEARCH_UNAVAILABLE");
    }
    if (typeof query !== "string" || !query.trim() || query.trim().length > QUERY_MAX) {
      throw new AppError(`Search query must be between 1 and ${QUERY_MAX} characters.`, 400, "INVALID_RESEARCH_QUERY");
    }

    const payload = await fetchProviderJson({
      url: "https://api.search.brave.com/res/v1/llm/context",
      options: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Subscription-Token": this.apiKey
        },
        body: JSON.stringify({
          q: query.trim(),
          maximum_number_of_urls: SOURCE_MAX,
          maximum_number_of_tokens: 4096,
          context_threshold_mode: "balanced",
          safesearch: "moderate"
        })
      },
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      signal,
      providerName: "Brave Search",
      mapHttpError: (status) => {
        if (status === 401 || status === 403 || status === 422) return new AppError("The Brave Search API key or subscription was rejected. Check BRAVE_SEARCH_API_KEY.", 502, "BRAVE_AUTH_FAILED");
        if (status === 402) return new AppError("Brave Search credits or a usage limit have been exhausted.", 429, "BRAVE_QUOTA_EXCEEDED");
        if (status === 429) return new AppError("Brave Search rate-limited the request or the monthly quota was reached.", 429, "BRAVE_RATE_LIMITED");
        return new AppError("Brave Search could not process the request.", 502, "BRAVE_SEARCH_FAILED");
      }
    });

    const results = payload?.grounding?.generic;
    if (!Array.isArray(results)) {
      throw new AppError("Brave Search returned an invalid search response.", 502, "WEB_SEARCH_INVALID_RESPONSE");
    }
    const sources = results.slice(0, SOURCE_MAX).flatMap((result) => {
      const url = safeHttpsUrl(result?.url);
      if (!url || typeof result?.title !== "string") return [];
      const content = Array.isArray(result.snippets)
        ? result.snippets.filter((snippet) => typeof snippet === "string").join("\n")
        : "";
      return [{ title: result.title.slice(0, 240), url, content: content.slice(0, CONTENT_MAX) }];
    });
    return { query: query.trim(), sources };
  }
}
