import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/core/errors/AppError.js";
import { fetchProviderJson } from "../../src/research/providerHttp.js";

const requestOptions = {
  url: "https://provider.example/search",
  options: { method: "POST" },
  providerName: "Example Search",
  mapHttpError: () => new AppError("Provider failed.", 502, "PROVIDER_FAILED")
};

test("provider JSON requests cancel oversized response bodies", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2 * 1024 * 1024));
      controller.enqueue(new Uint8Array([0]));
    },
    cancel() {
      cancelled = true;
    }
  });

  await assert.rejects(() => fetchProviderJson({
    ...requestOptions,
    fetchImpl: async () => new Response(body)
  }), {
    code: "WEB_SEARCH_INVALID_RESPONSE",
    statusCode: 502
  });
  assert.equal(cancelled, true);
});

test("provider JSON requests reject malformed JSON with a safe error", async () => {
  await assert.rejects(() => fetchProviderJson({
    ...requestOptions,
    fetchImpl: async () => new Response("not JSON")
  }), {
    code: "WEB_SEARCH_INVALID_RESPONSE",
    statusCode: 502,
    message: "Example Search returned an invalid response."
  });
});

test("provider JSON requests refuse redirects instead of forwarding credentials", async () => {
  let requestOptions;
  const service = fetchProviderJson({
    ...requestOptionsBase(),
    options: {
      method: "GET",
      headers: { Authorization: "Bearer secret" }
    },
    fetchImpl: async (_url, options) => {
      requestOptions = options;
      return new Response(null, { status: 302, headers: { location: "https://other.example/collect" } });
    }
  });
  await assert.rejects(service, { code: "PROVIDER_FAILED" });
  assert.equal(requestOptions.redirect, "error");
});

function requestOptionsBase() {
  return {
    url: "https://provider.example/search",
    providerName: "Example Search",
    mapHttpError: () => new AppError("Provider failed.", 502, "PROVIDER_FAILED")
  };
}
