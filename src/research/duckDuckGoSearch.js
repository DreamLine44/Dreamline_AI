import { SafeSearchType, search } from "duck-duck-scrape";
import { AppError } from "../core/errors/AppError.js";

const SEARCH_TIMEOUT_MS = 8_000;
const MAX_RESULTS = 5;
const MAX_EXTRACTED_PAGES = 2;
const PAGE_TIMEOUT_MS = 12_000;
const SNIPPET_MAX = 1_000;

function cleanText(value) {
  return String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SNIPPET_MAX);
}

function safeResultUrl(value) {
  try {
    const raw = String(value ?? "");
    let candidate = raw;
    if (raw.startsWith("//")) candidate = `https:${raw}`;
    const redirect = candidate.includes("/l/?")
      ? new URL(candidate, "https://html.duckduckgo.com")
      : null;
    if (redirect) {
      const uddg = redirect.searchParams.get("uddg");
      if (uddg) candidate = uddg;
    }
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export class DuckDuckGoSearchService {
  id = "duckduckgo";
  displayName = "DuckDuckGo (keyless)";
  configured = true;

  constructor({ searchImpl = search, extractWebsite, logger = { warn() {} }, fetchImpl = globalThis.fetch } = {}) {
    this.searchImpl = searchImpl;
    this.extractWebsite = extractWebsite;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
  }

  async #htmlFallback(query, signal) {
    const url = new URL("https://html.duckduckgo.com/html/");
    url.search = new URLSearchParams({ q: query });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    const abortFromCaller = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    try {
      const response = await this.fetchImpl(url.href, {
        headers: {
          Accept: "text/html",
          "User-Agent": "DreamLine-AI/1.0 (+keyless-research)"
        },
        redirect: "error",
        signal: controller.signal
      });
      if (!response.ok) throw new AppError("DuckDuckGo HTML search failed.", 502, "DUCKDUCKGO_SEARCH_FAILED");
      const html = await response.text();
      if (Buffer.byteLength(html, "utf8") > 2 * 1024 * 1024) {
        throw new AppError("DuckDuckGo returned an oversized page.", 502, "DUCKDUCKGO_SEARCH_FAILED");
      }
      const seen = new Set();
      const candidates = [...html.matchAll(/<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
        .flatMap((match) => {
        const url = safeResultUrl(match[1]?.replace(/&amp;/gi, "&"));
        const title = cleanText(match[2]);
        const position = (match.index ?? 0) + match[0].length;
        const region = html.slice(position, position + 1800);
        const snippet = region.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<(?:\/(?:a|td|div)>|[a-z])/i)
          ?? region.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]{10,500}?)(?:<\/(?:a|td|div)>)/i);
        const content = cleanText(snippet?.[1]) || title;
        if (!url || !title || !content || seen.has(url)) return [];
        seen.add(url);
        return [{ title, url, content }];
      }).slice(0, MAX_RESULTS);
      if (!candidates.length) throw new AppError("DuckDuckGo returned no usable sources.", 502, "DUCKDUCKGO_SEARCH_FAILED");
      return { query, sources: candidates };
    } catch (error) {
      if (error?.isOperational) throw error;
      if (signal?.aborted) throw new AppError("Web search was cancelled.", 499, "REQUEST_CANCELLED");
      if (controller.signal.aborted) throw new AppError("DuckDuckGo HTML search timed out.", 504, "DUCKDUCKGO_SEARCH_TIMEOUT");
      throw new AppError("DuckDuckGo HTML search could not be reached.", 502, "DUCKDUCKGO_SEARCH_FAILED");
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }

  async search(query, { signal } = {}) {
    if (signal?.aborted) {
      throw new AppError("Web search was cancelled.", 499, "REQUEST_CANCELLED");
    }

    let response;
    try {
      response = await this.searchImpl(query, {
        safeSearch: SafeSearchType.MODERATE,
        region: "wt-wt",
        locale: "en-us"
      }, {
        signal,
        open_timeout: SEARCH_TIMEOUT_MS,
        read_timeout: SEARCH_TIMEOUT_MS
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new AppError("Web search was cancelled.", 499, "REQUEST_CANCELLED");
      }
      try {
        return await this.#htmlFallback(query, signal);
      } catch (fallbackError) {
        if (signal?.aborted || fallbackError?.code === "REQUEST_CANCELLED") {
          throw new AppError("Web search was cancelled.", 499, "REQUEST_CANCELLED");
        }
        throw new AppError(
          "DuckDuckGo search could not be completed. Please try again later.",
          502,
          "DUCKDUCKGO_SEARCH_FAILED"
        );
      }
    }

    let candidates = (response?.results ?? [])
      .map((result) => {
        const url = safeResultUrl(result?.url);
        const title = cleanText(result?.title);
        const content = cleanText(result?.description);
        return url && title && content ? { title, url, content } : null;
      })
      .filter(Boolean)
      .slice(0, MAX_RESULTS);

    if (!candidates.length) {
      const fallback = await this.#htmlFallback(query, signal);
      candidates = fallback.sources;
    }

    if (!this.extractWebsite) {
      return { query, sources: candidates };
    }

    const extracted = await Promise.allSettled(candidates.slice(0, MAX_EXTRACTED_PAGES).map(async (source) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), PAGE_TIMEOUT_MS);
      const abortFromRequest = () => controller.abort();
      signal?.addEventListener("abort", abortFromRequest, { once: true });
      try {
        const result = await this.extractWebsite(source.url, { signal: controller.signal });
        const content = cleanText(result?.content);
        if (!content) throw new Error("The page extractor returned no readable content.");
        return { ...source, title: cleanText(result.source?.title) || source.title, content };
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abortFromRequest);
      }
    }));

    const sources = [...candidates];
    extracted.forEach((result, index) => {
      if (result.status === "fulfilled") {
        sources[index] = result.value;
      } else if (signal?.aborted) {
        throw new AppError("Web search was cancelled.", 499, "REQUEST_CANCELLED");
      } else {
        this.logger.warn("duckduckgo_page_extraction_failed", {
          error: result.reason?.code ?? "PAGE_EXTRACTION_FAILED"
        });
      }
    });

    return { query, sources };
  }
}
