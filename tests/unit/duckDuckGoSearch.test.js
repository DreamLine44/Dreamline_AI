import assert from "node:assert/strict";
import test from "node:test";
import { DuckDuckGoSearchService } from "../../src/research/duckDuckGoSearch.js";

test("DuckDuckGo search normalizes bounded HTTPS results", async () => {
  const service = new DuckDuckGoSearchService({
    searchImpl: async () => ({
      results: [
        {
          title: "Test result",
          description: "A live search description",
          url: "https://example.com/result"
        },
        {
          title: "Unsafe result",
          description: "Should not be returned",
          url: "http://example.com/result"
        }
      ]
    })
  });

  const result = await service.search("test query");
  assert.equal(result.query, "test query");
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, "https://example.com/result");
  assert.equal(result.sources[0].title, "Test result");
});

test("DuckDuckGo search preserves the caller abort signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const service = new DuckDuckGoSearchService({
    searchImpl: async () => {
      throw new Error("should not run");
    }
  });
  await assert.rejects(
    () => service.search("test", { signal: controller.signal }),
    (error) => error.code === "REQUEST_CANCELLED"
  );
});

test("DuckDuckGo search falls back to the HTTPS HTML endpoint", async () => {
  const service = new DuckDuckGoSearchService({
    searchImpl: async () => {
      throw new Error("anomaly");
    },
    fetchImpl: async () => ({
      ok: true,
      text: async () => `
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Flatest">Latest update</a>
          <div class="result__snippet">A current HTTPS result.</div>
        </div>`
    })
  });
  const result = await service.search("latest update");
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, "https://example.com/latest");
});
