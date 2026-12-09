import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { TavilySearchService } from "../../src/research/tavilySearch.js";

test("Tavily basic search uses one-credit settings and returns only HTTPS citations", async () => {
  let requestUrl;
  let requestOptions;
  const service = new TavilySearchService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        results: [
          { title: "Useful source", url: "https://example.com/article", content: "Relevant evidence" },
          { title: "Unsafe source", url: "http://example.com", content: "not trusted" }
        ]
      });
    }
  });

  const result = await service.search("how to plan a study routine");
  assert.equal(requestUrl, "https://api.tavily.com/search");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.redirect, "error");
  assert.equal(requestOptions.headers.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(requestOptions.body), {
    query: "how to plan a study routine",
    search_depth: "basic",
    max_results: 5,
    include_answer: false,
    include_raw_content: false
  });
  assert.deepEqual(result.sources.map(({ title, url }) => ({ title, url })), [
    { title: "Useful source", url: "https://example.com/article" }
  ]);
});

test("Tavily search requires a key and validates query bounds", async () => {
  const unconfigured = new TavilySearchService({ apiKey: "" });
  await assert.rejects(() => unconfigured.search("test"), { code: "RESEARCH_UNAVAILABLE" });

  const configured = new TavilySearchService({ apiKey: "test-key" });
  await assert.rejects(() => configured.search(" "), { code: "INVALID_RESEARCH_QUERY" });
  await assert.rejects(() => configured.search("x".repeat(501)), { code: "INVALID_RESEARCH_QUERY" });
});

test("Tavily quota errors do not claim that a paid upgrade happened", async () => {
  const service = new TavilySearchService({
    apiKey: "test-key",
    fetchImpl: async () => new Response(null, { status: 429 })
  });
  await assert.rejects(() => service.search("test"), {
    code: "RESEARCH_QUOTA_EXCEEDED",
    statusCode: 429
  });
});

test("Tavily rejects malformed results and credential-bearing source URLs", async () => {
  const malformed = new TavilySearchService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({ results: "not-an-array" })
  });
  await assert.rejects(() => malformed.search("test"), {
    code: "RESEARCH_INVALID_RESPONSE",
    statusCode: 502
  });

  const credentials = new TavilySearchService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({
      results: [{ title: "Credential URL", url: "https://user:password@example.com/private", content: "private" }]
    })
  });
  assert.deepEqual((await credentials.search("test")).sources, []);
});
