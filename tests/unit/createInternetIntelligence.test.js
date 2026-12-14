import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createInternetIntelligence } from "../../src/research/createInternetIntelligence.js";

test("keyless search and Jina remain available without optional provider credentials", () => {
  const service = createInternetIntelligence();

  assert.deepEqual(service.providerStatuses, [
    { id: "tavily", name: "Tavily Search", configured: false },
    { id: "exa", name: "Exa", configured: false },
    { id: "brave", name: "Brave Search", configured: false },
    { id: "duckduckgo", name: "DuckDuckGo (keyless)", configured: true }
  ]);
  assert.deepEqual(service.websiteExtractionStatuses, [
    { id: "firecrawl", name: "Firecrawl", configured: false },
    { id: "jina", name: "Jina Reader", configured: true }
  ]);
  assert.equal(service.deepResearchConfigured, true);
  assert.equal(service.deepResearchProviderStatuses.find(({ id }) => id === "duckduckgo").configured, true);
});

test("all supplied API keys configure their existing adapters without appearing in diagnostics", () => {
  const service = createInternetIntelligence({
    config: {
      tavilyApiKey: "tavily-test-secret",
      exaApiKey: "exa-test-secret",
      braveSearchApiKey: "brave-test-secret",
      firecrawlApiKey: "firecrawl-test-secret",
      jinaApiKey: "jina-test-secret"
    }
  });
  const diagnostics = JSON.stringify({
    providers: service.providerStatuses,
    extractionProviders: service.websiteExtractionStatuses,
    deepResearchEnabled: service.deepResearchConfigured,
    deepResearchProvider: service.deepResearchProvider?.id
  });

  assert.equal(service.providerStatuses.every((provider) => provider.configured), true);
  assert.equal(service.websiteExtractionStatuses.every((provider) => provider.configured), true);
  assert.equal(service.deepResearchConfigured, true);
  assert.equal(service.deepResearchProvider.id, "tavily");
  for (const secret of ["tavily-test-secret", "exa-test-secret", "brave-test-secret", "firecrawl-test-secret", "jina-test-secret"]) {
    assert.equal(diagnostics.includes(secret), false);
  }
});
