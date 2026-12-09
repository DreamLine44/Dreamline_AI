import { load } from "cheerio";
import { SafeSearchType, search } from "duck-duck-scrape";
import { AppError } from "../core/errors/AppError.js";

const SEARCH_TIMEOUT_MS = 8_000;
const MAX_RESULTS = 5;
const MAX_EXTRACTED_PAGES = 2;
const PAGE_TIMEOUT_MS = 12_000;
const SNIPPET_MAX = 1_000;

function cleanText(value) {
  return load(`<div>${typeof value === "string" ? value : ""}</div>`)("div")
    .text()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SNIPPET_MAX);
}

function safeResultUrl(value) {
  try {
    const url = new URL(value);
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

  constructor({ searchImpl = search, extractWebsite, logger = { warn() {} } } = {}) {
    this.searchImpl = searchImpl;
    this.extractWebsite = extractWebsite;
    this.logger = logger;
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
      throw new AppError(
        "DuckDuckGo search could not be completed. Please try again later.",
        502,
        "DUCKDUCKGO_SEARCH_FAILED"
      );
    }

    const candidates = (response?.results ?? [])
      .map((result) => {
        const url = safeResultUrl(result?.url);
        const title = cleanText(result?.title);
        const content = cleanText(result?.description);
        return url && title && content ? { title, url, content } : null;
      })
      .filter(Boolean)
      .slice(0, MAX_RESULTS);

    if (!this.extractWebsite || !candidates.length) {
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
