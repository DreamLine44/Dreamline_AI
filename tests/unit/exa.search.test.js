import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ExaSearchService } from "../../src/research/exaSearch.js";

test("Exa uses budget-conscious semantic search and returns bounded HTTPS sources", async () => {
  let requestUrl;
  let requestOptions;
  const service = new ExaSearchService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        results: [
          { title: "Semantic result", url: "https://example.com/paper", highlights: ["Relevant finding."] },
          { title: "Unsafe result", url: "http://example.com/paper", highlights: ["Discard this."] }
        ]
      });
    }
  });

  const result = await service.search("recent papers about retrieval augmented generation");
  assert.equal(requestUrl, "https://api.exa.ai/search");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.headers.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(requestOptions.body), {
    query: "recent papers about retrieval augmented generation",
    type: "lite",
    numResults: 5,
    contents: { highlights: true }
  });
  assert.deepEqual(result.sources, [{
    title: "Semantic result",
    url: "https://example.com/paper",
    content: "Relevant finding."
  }]);
});

test("Exa requires a key, validates input and maps quota failures", async () => {
  await assert.rejects(() => new ExaSearchService().search("test"), { code: "EXA_SEARCH_UNAVAILABLE" });
  const configured = new ExaSearchService({ apiKey: "test-key" });
  await assert.rejects(() => configured.search(" "), { code: "INVALID_RESEARCH_QUERY" });
  await assert.rejects(() => configured.search("x".repeat(501)), { code: "INVALID_RESEARCH_QUERY" });

  const quotaLimited = new ExaSearchService({
    apiKey: "test-key",
    fetchImpl: async () => new Response(null, { status: 402 })
  });
  await assert.rejects(() => quotaLimited.search("test"), {
    code: "EXA_QUOTA_EXCEEDED",
    statusCode: 429
  });
});
