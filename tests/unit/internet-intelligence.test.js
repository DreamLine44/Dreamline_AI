import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors/AppError.js";
import { InternetIntelligenceService } from "../../src/research/InternetIntelligence.js";

const source = { title: "Authoritative source", url: "https://example.com/article", content: "Evidence." };

test("webSearch delegates through the configured provider and identifies its source", async () => {
  const abortController = new AbortController();
  let received;
  const provider = {
    id: "example",
    displayName: "Example Search",
    configured: true,
    async search(query, options) {
      received = { query, options };
      return { query, sources: [source] };
    }
  };
  const internet = new InternetIntelligenceService({
    webSearchProviders: [provider],
    defaultWebSearchProvider: "example"
  });

  const result = await internet.webSearch("find a source", { signal: abortController.signal });

  assert.equal(internet.configured, true);
  assert.equal(internet.providerName, "Example Search");
  assert.equal(received.query, "find a source");
  assert.equal(received.options.signal, abortController.signal);
  assert.deepEqual(result, { provider: "example", query: "find a source", sources: [source] });
});

test("automatic web search rotates across configured providers, including when the default is unconfigured", async () => {
  const calls = [];
  const provider = (id, configured) => ({
    id,
    displayName: id.toUpperCase(),
    configured,
    async search(query) {
      calls.push(id);
      return { query, sources: [{ ...source, url: `https://${id}.example/article` }] };
    }
  });
  const internet = new InternetIntelligenceService({
    webSearchProviders: [
      provider("tavily", false),
      provider("exa", true),
      provider("duckduckgo", true)
    ],
    defaultWebSearchProvider: "tavily"
  });

  assert.equal(internet.configured, true);
  assert.equal(internet.providerName, "Multi-source search (EXA, DUCKDUCKGO)");
  assert.deepEqual([
    (await internet.webSearch("first")).provider,
    (await internet.webSearch("second")).provider,
    (await internet.webSearch("third")).provider,
    (await internet.webSearch("fourth")).provider
  ], ["exa", "duckduckgo", "exa", "duckduckgo"]);
  assert.deepEqual(calls, ["exa", "duckduckgo", "exa", "duckduckgo"]);
});

test("webSearchAll queries every configured provider and deduplicates sources across them", async () => {
  const calls = [];
  const provider = (id) => ({
    id,
    displayName: id.toUpperCase(),
    configured: true,
    async search(query) {
      calls.push(id);
      return {
        query,
        sources: [
          { title: `${id} source`, url: `https://${id}.example/article`, content: `${id} evidence.` },
          { title: "Shared source", url: "https://shared.example/article", content: "Shared evidence." }
        ]
      };
    }
  });
  const internet = new InternetIntelligenceService({
    webSearchProviders: [provider("tavily"), provider("exa"), provider("duckduckgo")],
    defaultWebSearchProvider: "tavily"
  });

  const result = await internet.webSearchAll("  compare these sources  ");

  assert.deepEqual(calls.sort(), ["duckduckgo", "exa", "tavily"]);
  assert.equal(result.query, "compare these sources");
  assert.equal(result.provider, "multiple");
  assert.equal(result.partial, false);
  assert.deepEqual(result.providers.map(({ id, status }) => [id, status]), [
    ["tavily", "searched"],
    ["exa", "searched"],
    ["duckduckgo", "searched"]
  ]);
  assert.deepEqual([...new Set(result.sources.map(({ provider: id }) => id))], ["tavily", "exa", "duckduckgo"]);
  assert.equal(result.sources.length, 4);
  assert.equal(new Set(result.sources.map(({ url }) => url)).size, 4);
});

test("webSearchAll keeps successful evidence and identifies providers that failed", async () => {
  const internet = new InternetIntelligenceService({
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search() { throw new AppError("Quota exceeded.", 429, "TAVILY_QUOTA_EXCEEDED"); }
      },
      {
        id: "exa",
        configured: true,
        async search(query) {
          return { query, sources: [{ ...source, url: "https://exa.example/article" }] };
        }
      }
    ],
    defaultWebSearchProvider: "tavily"
  });

  const result = await internet.webSearchAll("find evidence");

  assert.equal(result.partial, true);
  assert.deepEqual(result.providers.map(({ id, status }) => [id, status]), [
    ["tavily", "failed"],
    ["exa", "searched"]
  ]);
  assert.equal(result.sources[0].provider, "exa");
});

test("automatic search falls back on provider quota errors and cools down that provider", async () => {
  let now = 1_000;
  let tavilyCalls = 0;
  let exaCalls = 0;
  const internet = new InternetIntelligenceService({
    now: () => now,
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search(query) {
          tavilyCalls += 1;
          if (tavilyCalls === 1) throw new AppError("Quota exceeded.", 429, "TAVILY_QUOTA_EXCEEDED");
          return { query, sources: [source] };
        }
      },
      {
        id: "exa",
        configured: true,
        async search(query) {
          exaCalls += 1;
          return { query, sources: [{ ...source, url: "https://exa.example/article" }] };
        }
      }
    ],
    defaultWebSearchProvider: "tavily"
  });

  assert.equal((await internet.webSearch("first")).provider, "exa");
  assert.equal((await internet.webSearch("second")).provider, "exa");
  assert.equal(tavilyCalls, 1);
  assert.equal(exaCalls, 2);

  now += 5 * 60_000;
  assert.equal((await internet.webSearch("after cooldown")).provider, "tavily");
  assert.equal(tavilyCalls, 2);
});

test("web-search failover logs provider failures without recording query contents", async () => {
  const warnings = [];
  const internet = new InternetIntelligenceService({
    logger: { warn(event, metadata) { warnings.push({ event, metadata }); } },
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search() { throw new AppError("Provider timed out.", 504, "RESEARCH_TIMEOUT"); }
      },
      {
        id: "exa",
        configured: true,
        async search(query) { return { query, sources: [source] }; }
      }
    ],
    defaultWebSearchProvider: "tavily"
  });

  assert.equal((await internet.webSearch("private query text")).provider, "exa");
  assert.deepEqual(warnings, [{
    event: "web_search_provider_failed",
    metadata: {
      providerId: "tavily",
      errorCode: "RESEARCH_TIMEOUT",
      cooldownMs: 30_000,
      fallbackProviderId: "exa"
    }
  }]);
  assert.equal(JSON.stringify(warnings).includes("private query text"), false);
});

test("automatic search tries another provider when the first has no usable sources", async () => {
  const calls = [];
  const internet = new InternetIntelligenceService({
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search(query) {
          calls.push("tavily");
          return { query, sources: [{ title: "Empty", url: "https://empty.example", content: " " }] };
        }
      },
      {
        id: "exa",
        configured: true,
        async search(query) {
          calls.push("exa");
          return { query, sources: [source] };
        }
      }
    ],
    defaultWebSearchProvider: "tavily"
  });

  const result = await internet.webSearch("find evidence");
  assert.equal(result.provider, "exa");
  assert.deepEqual(calls, ["tavily", "exa"]);
});

test("an explicitly selected search provider is not silently replaced", async () => {
  let fallbackCalled = false;
  const internet = new InternetIntelligenceService({
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search() { throw new AppError("Rate limited.", 429, "TAVILY_RATE_LIMITED"); }
      },
      {
        id: "exa",
        configured: true,
        async search(query) {
          fallbackCalled = true;
          return { query, sources: [source] };
        }
      }
    ],
    defaultWebSearchProvider: "tavily"
  });

  await assert.rejects(() => internet.webSearch("query", { providerId: "tavily" }), {
    code: "TAVILY_RATE_LIMITED"
  });
  assert.equal(fallbackCalled, false);
});

test("webSearch rejects invalid provider results instead of returning malformed citations", async () => {
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{
      id: "example",
      configured: true,
      async search(query) {
        return { query, sources: [{ ...source, url: "http://example.com/article" }] };
      }
    }],
    defaultWebSearchProvider: "example"
  });

  await assert.rejects(() => internet.webSearch("find a source"), {
    code: "WEB_SEARCH_INVALID_RESPONSE",
    statusCode: 502
  });
});

test("webSearch providers require unique identifiers and an explicit default", () => {
  const provider = { id: "example", async search() {} };
  assert.throws(() => new InternetIntelligenceService({ webSearchProviders: [provider, provider] }), /registered more than once/);
  assert.throws(() => new InternetIntelligenceService({ webSearchProviders: [provider], defaultWebSearchProvider: "missing" }), /not registered/);
});

test("deep research is optional and delegates separately from web search when configured", async () => {
  let receivedInput;
  const provider = {
    id: "tavily",
    displayName: "Tavily Research",
    configured: true,
    async createTask(input, options) {
      receivedInput = input;
      return { requestId: `${input}:${options.model}`, status: "pending" };
    },
    async getTask(requestId) {
      return { status: "completed", report: requestId };
    }
  };
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{
      id: "tavily",
      configured: true,
      async search(query) {
        return { query, sources: [{ ...source, content: "Search evidence for a deeper investigation." }] };
      }
    }],
    deepResearchProviders: [provider]
  });

  assert.equal(internet.deepResearchConfigured, true);
  const task = await internet.startDeepResearch("compare", { model: "mini" });
  assert.equal(task.requestId, `${receivedInput}:mini`);
  assert.equal(task.status, "pending");
  assert.equal(task.providerId, "tavily");
  assert.deepEqual(task.sources.map(({ provider: id }) => id), ["tavily"]);
  assert.match(receivedInput, /Search evidence for a deeper investigation/);
  assert.deepEqual(await internet.getDeepResearchTask("task-1"), {
    status: "completed",
    report: "task-1",
    sources: []
  });
});

test("Deep Research uses all available search providers when Tavily Deep Research is unavailable", async () => {
  const called = [];
  const provider = (id) => ({
    id,
    displayName: id.toUpperCase(),
    configured: true,
    async search(query) {
      called.push(id);
      return { query, sources: [{ ...source, title: `${id} findings`, url: `https://${id}.example/report`, content: `${id} live evidence.` }] };
    }
  });
  const internet = new InternetIntelligenceService({
    webSearchProviders: [provider("exa"), provider("duckduckgo")],
    defaultWebSearchProvider: "exa",
    deepResearchProviders: [{ id: "tavily", configured: false, async createTask() {}, async getTask() {} }]
  });

  const result = await internet.startDeepResearch("Find current details about a named place.");

  assert.equal(internet.deepResearchConfigured, true);
  assert.equal(result.status, "completed");
  assert.equal(result.providerId, "multi_search");
  assert.deepEqual(called.sort(), ["duckduckgo", "exa"]);
  assert.deepEqual(result.sources.map(({ provider: id }) => id), ["exa", "duckduckgo"]);
  assert.match(result.report, /live search snippets/);
  assert.match(result.report, /exa live evidence/);
});

test("Tavily Deep Research submission failures remain visible alongside successful search providers", async () => {
  const internet = new InternetIntelligenceService({
    webSearchProviders: [
      {
        id: "tavily",
        configured: true,
        async search(query) {
          return { query, sources: [{ ...source, content: "Tavily live search evidence." }] };
        }
      },
      {
        id: "exa",
        configured: true,
        async search() {
          throw new AppError("Provider unavailable.", 503, "EXA_TEMPORARY_FAILURE");
        }
      }
    ],
    deepResearchProviders: [{
      id: "tavily",
      configured: true,
      async createTask() { throw new AppError("Research quota exceeded.", 429, "TAVILY_RESEARCH_QUOTA_EXCEEDED"); },
      async getTask() {}
    }]
  });

  const result = await internet.startDeepResearch("Research this place.");

  assert.equal(result.status, "completed");
  assert.deepEqual(result.providers.map(({ id, status, errorCode }) => [id, status, errorCode]), [
    ["tavily", "searched", undefined],
    ["exa", "failed", "EXA_TEMPORARY_FAILURE"],
    ["tavily_research", "failed", "TAVILY_RESEARCH_QUOTA_EXCEEDED"]
  ]);
  assert.match(result.report, /Tavily Deep Research could not be started/);
});

test("Deep Research bounds its supplemental web query without truncating the research-task prompt", async () => {
  let searchQuery;
  let submittedPrompt;
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{
      id: "exa",
      configured: true,
      async search(query) {
        searchQuery = query;
        return { query, sources: [{ ...source, url: "https://exa.example/place", content: "Supporting live evidence." }] };
      }
    }],
    defaultWebSearchProvider: "exa",
    deepResearchProviders: [{
      id: "tavily",
      configured: true,
      async createTask(input) {
        submittedPrompt = input;
        return { requestId: "task-1", status: "pending" };
      },
      async getTask() {}
    }]
  });
  const input = "a".repeat(900);

  await internet.startDeepResearch(input);

  assert.equal(searchQuery.length, 500);
  assert.ok(submittedPrompt.startsWith(input));
  assert.match(submittedPrompt, /Supporting live evidence/);
  assert.ok(submittedPrompt.length <= 4000);
});

test("semantic search uses its configured provider without changing default web search", async () => {
  const calls = [];
  const makeProvider = (id) => ({
    id,
    configured: true,
    async search(query) {
      calls.push(id);
      return { query, sources: [{ ...source, url: `https://${id}.example/article` }] };
    }
  });

  const internet = new InternetIntelligenceService({
    webSearchProviders: [makeProvider("tavily"), makeProvider("exa")],
    semanticSearchProvider: "exa"
  });

  assert.equal((await internet.webSearch("latest news")).provider, "tavily");
  assert.equal((await internet.semanticSearch("research papers about RAG")).provider, "exa");
  assert.deepEqual(calls, ["tavily", "exa"]);
  assert.deepEqual(internet.providerStatuses, [
    { id: "tavily", name: "tavily", configured: true },
    { id: "exa", name: "exa", configured: true }
  ]);
});

test("webSearch deduplicates canonical HTTPS sources and keeps valid publication dates", async () => {
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{
      id: "example",
      configured: true,
      async search(query) {
        return {
          query,
          sources: [
            { ...source, url: "https://EXAMPLE.com/article#first", publishedAt: "2025-02-01" },
            { ...source, url: "https://example.com/article#duplicate" },
            { ...source, url: "https://example.com/other", publishedAt: "not a date" }
          ]
        };
      }
    }],
    defaultWebSearchProvider: "example"
  });

  const result = await internet.webSearch("find a source");
  assert.deepEqual(result.sources, [
    { ...source, url: "https://example.com/article", publishedAt: "2025-02-01T00:00:00.000Z" },
    { ...source, url: "https://example.com/other" }
  ]);
});

test("webSearch discards source entries without extractable evidence", async () => {
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{
      id: "example",
      configured: true,
      async search(query) {
        return {
          query,
          sources: [
            { ...source, content: "  " },
            { ...source, url: "https://example.com/evidence", content: "Relevant evidence." }
          ]
        };
      }
    }],
    defaultWebSearchProvider: "example"
  });

  const result = await internet.webSearch("find evidence");
  assert.deepEqual(result.sources.map(({ url }) => url), ["https://example.com/evidence"]);
});

test("website extraction delegates to its configured provider and rejects malformed results", async () => {
  const abortController = new AbortController();
  const provider = {
    id: "firecrawl",
    configured: true,
    async extractWebsite(url, options) {
      assert.equal(url, "https://example.com");
      assert.equal(options.signal, abortController.signal);
      return {
        provider: "firecrawl",
        source: { url: "https://example.com", title: null },
        content: "Extracted page.",
        extractedAt: "2025-01-01T00:00:00.000Z"
      };
    }
  };
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{ id: "tavily", search: async (query) => ({ query, sources: [] }) }],
    websiteExtractionProviders: [provider],
    defaultWebsiteExtractionProvider: "firecrawl"
  });
  const result = await internet.extractWebsite("https://example.com", { signal: abortController.signal });
  assert.equal(internet.websiteExtractionConfigured, true);
  assert.equal(result.provider, "firecrawl");

  const malformed = new InternetIntelligenceService({
    webSearchProviders: [{ id: "tavily", search: async (query) => ({ query, sources: [] }) }],
    websiteExtractionProviders: [{
      ...provider,
      async extractWebsite() {
        return {
          provider: "firecrawl",
          source: { url: "http://example.com" },
          content: "Extracted page.",
          extractedAt: "2025-01-01T00:00:00.000Z"
        };
      }
    }],
    defaultWebsiteExtractionProvider: "firecrawl"
  });
  await assert.rejects(() => malformed.extractWebsite("https://example.com"), {
    code: "WEBSITE_EXTRACTION_INVALID_RESPONSE",
    statusCode: 502
  });
});

test("website extraction prefers Jina for PDFs and Firecrawl for ordinary pages", async () => {
  const calls = [];
  const provider = (id) => ({
    id,
    configured: true,
    async extractWebsite(url) {
      calls.push({ id, url });
      return {
        provider: id,
        source: { url, title: null },
        content: "Extracted page.",
        extractedAt: "2025-01-01T00:00:00.000Z"
      };
    }
  });
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{ id: "tavily", search: async (query) => ({ query, sources: [] }) }],
    websiteExtractionProviders: [provider("firecrawl"), provider("jina")],
    defaultWebsiteExtractionProvider: "firecrawl"
  });

  await internet.extractWebsite("https://example.com/article");
  await internet.extractWebsite("https://example.com/report.pdf?download=1");

  assert.deepEqual(calls.map(({ id }) => id), ["firecrawl", "jina"]);
  assert.deepEqual(internet.websiteExtractionStatuses, [
    { id: "firecrawl", name: "firecrawl", configured: true },
    { id: "jina", name: "jina", configured: true }
  ]);
});

test("website extraction falls back to a configured provider when the default is unconfigured", async () => {
  let calledProvider;
  const internet = new InternetIntelligenceService({
    webSearchProviders: [{ id: "tavily", search: async (query) => ({ query, sources: [] }) }],
    websiteExtractionProviders: [
      { id: "firecrawl", configured: false, async extractWebsite() { throw new Error("must not be called"); } },
      {
        id: "jina",
        configured: true,
        async extractWebsite(url) {
          calledProvider = "jina";
          return {
            provider: "jina",
            source: { url, title: null },
            content: "Extracted page.",
            extractedAt: "2025-01-01T00:00:00.000Z"
          };
        }
      }
    ],
    defaultWebsiteExtractionProvider: "firecrawl"
  });

  const result = await internet.extractWebsite("https://example.com/article");
  assert.equal(calledProvider, "jina");
  assert.equal(result.provider, "jina");
});

test("website extraction fails over from a failed default provider to another configured provider", async () => {
  const calls = [];
  const internet = new InternetIntelligenceService({
    logger: { warn() {} },
    webSearchProviders: [{ id: "tavily", async search(query) { return { query, sources: [] }; } }],
    websiteExtractionProviders: [
      {
        id: "firecrawl",
        configured: true,
        async extractWebsite() {
          calls.push("firecrawl");
          throw new AppError("Provider unavailable.", 502, "WEBSITE_EXTRACTION_FAILED");
        }
      },
      {
        id: "jina",
        configured: true,
        async extractWebsite(url) {
          calls.push("jina");
          return {
            provider: "jina",
            source: { url, title: null },
            content: "Extracted page.",
            extractedAt: "2025-01-01T00:00:00.000Z"
          };
        }
      }
    ],
    defaultWebsiteExtractionProvider: "firecrawl"
  });

  const result = await internet.extractWebsite("https://example.com/article");
  assert.equal(result.provider, "jina");
  assert.deepEqual(calls, ["firecrawl", "jina"]);
});
