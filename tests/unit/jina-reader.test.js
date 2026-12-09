import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { JinaReaderService } from "../../src/research/jinaReader.js";

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

test("Jina Reader extracts a public URL with privacy and robots headers and bounded output", async () => {
  let request;
  const content = "x".repeat(24_001);
  const service = new JinaReaderService({
    apiKey: "jina-test-key",
    dnsLookup: publicDns,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return response({ data: { title: "PDF report", description: "A report", content } });
    }
  });

  const result = await service.extractWebsite("https://example.com/report.pdf#page=1");

  assert.equal(service.configured, true);
  assert.equal(request.url, "https://r.jina.ai/");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.headers.Accept, "application/json");
  assert.equal(request.options.headers.Authorization, "Bearer jina-test-key");
  assert.equal(request.options.headers.DNT, "1");
  assert.equal(request.options.headers["X-No-Cache"], "true");
  assert.equal(request.options.headers["X-Robots-Txt"], "JinaReader");
  assert.equal(request.options.headers["X-Respond-With"], undefined);
  assert.equal(new URLSearchParams(request.options.body).get("url"), "https://example.com/report.pdf");
  assert.equal(result.provider, "jina");
  assert.equal(result.source.url, "https://example.com/report.pdf");
  assert.equal(result.source.title, "PDF report");
  assert.equal(result.content.length, 24_000);
  assert.equal(result.truncated, true);
});

test("Jina Reader validates public HTTPS targets before calling its API", async () => {
  let callCount = 0;
  const service = new JinaReaderService({
    dnsLookup: async () => [{ address: "10.0.0.1", family: 4 }],
    fetchImpl: async () => {
      callCount += 1;
      return response({ data: { content: "Must not be reached." } });
    }
  });

  for (const url of ["http://example.com", "https://127.0.0.1", "https://user:pass@example.com", "not a URL"]) {
    await assert.rejects(() => service.extractWebsite(url), {
      code: "INVALID_WEBSITE_URL",
      statusCode: 400
    });
  }
  assert.equal(callCount, 0);
});

test("Jina Reader remains available without an API key", async () => {
  let authorization;
  const service = new JinaReaderService({
    dnsLookup: publicDns,
    fetchImpl: async (_url, options) => {
      authorization = options.headers.Authorization;
      return response({ data: { content: "Extracted text." } });
    }
  });

  const result = await service.extractWebsite("https://example.com");
  assert.equal(service.configured, true);
  assert.equal(authorization, undefined);
  assert.equal(result.content, "Extracted text.");
});

test("Jina Reader maps quota failures and rejects malformed responses", async () => {
  const quotaExceeded = new JinaReaderService({
    dnsLookup: publicDns,
    fetchImpl: async () => response({ error: "provider detail" }, 429)
  });
  await assert.rejects(() => quotaExceeded.extractWebsite("https://example.com"), {
    code: "JINA_RATE_LIMITED",
    statusCode: 429
  });

  const invalid = new JinaReaderService({
    dnsLookup: publicDns,
    fetchImpl: async () => response({ data: { content: "  " } })
  });
  await assert.rejects(() => invalid.extractWebsite("https://example.com"), {
    code: "WEBSITE_EXTRACTION_INVALID_RESPONSE",
    statusCode: 502
  });
});
