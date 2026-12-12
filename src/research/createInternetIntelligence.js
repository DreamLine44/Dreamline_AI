import { InternetIntelligenceService } from "./InternetIntelligence.js";
import { DuckDuckGoSearchService } from "./duckDuckGoSearch.js";
import { TavilySearchService } from "./tavilySearch.js";
import { ExaSearchService } from "./exaSearch.js";
import { BraveSearchService } from "./braveSearch.js";
import { FirecrawlService } from "./firecrawl.js";
import { JinaReaderService } from "./jinaReader.js";
import { TavilyResearchService } from "./tavilyResearch.js";

export function createInternetIntelligence({ config = {}, logger, fetchImpl } = {}) {
  const jinaReader = new JinaReaderService({
    apiKey: config.jinaApiKey,
    fetchImpl,
    timeoutMs: 12_000
  });
  const duckDuckGo = new DuckDuckGoSearchService({
    extractWebsite: (url, options) => jinaReader.extractWebsite(url, options),
    logger,
    fetchImpl
  });
  const tavily = new TavilySearchService({ apiKey: config.tavilyApiKey, fetchImpl });
  const exa = new ExaSearchService({ apiKey: config.exaApiKey, fetchImpl });
  const brave = new BraveSearchService({ apiKey: config.braveSearchApiKey, fetchImpl });
  const firecrawl = new FirecrawlService({ apiKey: config.firecrawlApiKey, fetchImpl });
  const tavilyResearch = new TavilyResearchService({ apiKey: config.tavilyApiKey, fetchImpl });

  return new InternetIntelligenceService({
    webSearchProviders: [tavily, exa, brave, duckDuckGo],
    defaultWebSearchProvider: "tavily",
    logger,
    websiteExtractionProviders: [firecrawl, jinaReader],
    defaultWebsiteExtractionProvider: "firecrawl",
    deepResearchProviders: [tavilyResearch],
    defaultDeepResearchProvider: "tavily"
  });
}
