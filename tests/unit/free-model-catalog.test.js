import assert from "node:assert/strict";
import test from "node:test";
import {
  FreeModelCatalog,
  parseCloudflareFreeModels,
  parseGeminiFreeModels
} from "../../src/ai/free/FreeModelCatalog.js";

const GEMINI_MARKDOWN = `
# Gemini Developer API pricing
## Gemini 4 Hydrogen  {% id="gemini-4-hydrogen" %}
{% tab title="Standard" %}
* Input price
* Free of charge
* Output price
* Free of charge
{% /tab %}
## Gemini 4 Carbon  {% id="gemini-4-carbon" %}
{% tab title="Standard" %}
* Input price
* Not available
* Output price
* Not available
{% /tab %}
## [Gemma 4] {% id="gemma-4" %}
* Input price
* Free of charge
* Output price
* Free of charge
`;

const CLOUDFLARE_MARKDOWN = `
Our free allocation allows anyone to use a total of **10,000 Neurons per day**.
## LLM model pricing
| Model |
| @cf/meta/llama-3.3-70b-instruct-fp8-fast |
| @cf/openai/gpt-oss-120b |
| @cf/thinkingmachines/inkling-2-small |
## Embeddings model pricing
Some models require a paid billing method. This applies to @cf/thinkingmachines/inkling-2-small.
You can access these models with a paid plan.
`;

test("official pricing parsers identify only verified free models", () => {
  assert.deepEqual([...parseGeminiFreeModels(GEMINI_MARKDOWN)].sort(), ["gemini-4-hydrogen", "gemma-4"]);
  assert.deepEqual([...parseCloudflareFreeModels(CLOUDFLARE_MARKDOWN)].sort(), [
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/openai/gpt-oss-120b"
  ]);
});

test("catalog refresh caches successful official data and keeps it after a failed refresh", async () => {
  let calls = 0;
  let now = 1_700_000_000_000;
  const catalog = new FreeModelCatalog({
    now: () => now,
    refreshIntervalMs: 60_000,
    minFreeModels: { gemini: 1, cloudflare: 1 },
    fetchImpl: async (url) => {
      calls += 1;
      if (url.includes("aistudio")) {
        return new Response(GEMINI_MARKDOWN, { status: 200 });
      }
      return new Response(CLOUDFLARE_MARKDOWN, { status: 200 });
    }
  });

  const first = await catalog.refresh();
  assert.equal(first.every((result) => result.ok), true);
  assert.equal(catalog.isFree("gemini", "gemini-4-hydrogen"), true);
  assert.equal(catalog.isFree("gemini", "gemma-4-26b-a4b-it"), true);
  assert.equal(catalog.isFree("gemini", "gemini-4-carbon"), false);
  assert.equal(catalog.isFree("cloudflare", "@cf/openai/gpt-oss-120b"), true);

  catalog.fetchImpl = async () => {
    calls += 1;
    return new Response("not available", { status: 503 });
  };
  const second = await catalog.refresh();
  assert.equal(second.every((result) => result.ok), false);
  assert.equal(catalog.isFree("gemini", "gemini-4-hydrogen"), true, "the last good cache remains usable");
  assert.equal(catalog.describe().providers.gemini.state, "stale");
  assert.equal(calls, 4);
  now += 25 * 60 * 60 * 1000;
  assert.equal(catalog.isFree("gemini", "gemini-4-hydrogen"), false, "an expired stale cache fails closed");
});

test("a partial official catalog fails closed instead of replacing a verified cache", async () => {
  const catalog = new FreeModelCatalog({
    minFreeModels: { gemini: 5, cloudflare: 10 },
    fetchImpl: async (url) => new Response(
      url.includes("aistudio") ? GEMINI_MARKDOWN : CLOUDFLARE_MARKDOWN,
      { status: 200 }
    )
  });
  const results = await catalog.refresh();
  assert.equal(results.every((result) => result.ok), false);
  assert.equal(catalog.isFree("gemini", "gemini-4-hydrogen"), false);
  assert.equal(catalog.isFree("cloudflare", "@cf/openai/gpt-oss-120b"), false);
});

test("catalog retries failed refreshes promptly and stops its timer cleanly", async () => {
  let calls = 0;
  const catalog = new FreeModelCatalog({
    refreshIntervalMs: 20,
    minFreeModels: { gemini: 0 },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response("unavailable", { status: 503 })
        : new Response("", { status: 200 });
    }
  });

  catalog.start({ providerIds: ["gemini"] });
  await new Promise((resolve) => setTimeout(resolve, 70));
  catalog.stop();
  const callsAtStop = calls;
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.ok(callsAtStop >= 2, "a failed free-model catalog refresh is retried");
  assert.equal(calls, callsAtStop, "stopping prevents further scheduled refreshes");
});
