import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { BraveSearchService } from "../../src/research/braveSearch.js";

test("Brave LLM Context search returns bounded HTTPS sources", async () => {
  let requestUrl;
  let requestOptions;
  const service = new BraveSearchService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        grounding: {
          generic: [
            { title: "Context result", url: "https://example.com/news", snippets: ["Useful context."] },
            { title: "Unsafe result", url: "http://example.com/news", snippets: ["Discard this."] }
          ]
        }
      });
    }
  });

  const result = await service.search("today's technology news");
  assert.equal(requestUrl, "https://api.search.brave.com/res/v1/llm/context");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.headers["X-Subscription-Token"], "test-key");
  assert.deepEqual(JSON.parse(requestOptions.body), {
    q: "today's technology news",
    maximum_number_of_urls: 5,
    maximum_number_of_tokens: 4096,
    context_threshold_mode: "balanced",
    safesearch: "moderate"
  });
  assert.deepEqual(result.sources, [{
    title: "Context result",
    url: "https://example.com/news",
    content: "Useful context."
  }]);
});

test("Brave requires a key and reports rate limits without leaking provider details", async () => {
  await assert.rejects(() => new BraveSearchService().search("test"), { code: "BRAVE_SEARCH_UNAVAILABLE" });
  const configured = new BraveSearchService({ apiKey: "test-key" });
  await assert.rejects(() => configured.search("x".repeat(501)), { code: "INVALID_RESEARCH_QUERY" });

  const rateLimited = new BraveSearchService({
    apiKey: "test-key",
    fetchImpl: async () => new Response("private provider details", { status: 429 })
  });
  await assert.rejects(() => rateLimited.search("test"), {
    code: "BRAVE_RATE_LIMITED",
    statusCode: 429,
    message: "Brave Search rate-limited the request or the monthly quota was reached."
  });
});
