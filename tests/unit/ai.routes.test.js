import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { AppError } from "../../src/core/errors/AppError.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";
import { createAiRouter } from "../../src/api/routes/ai.routes.js";

async function withServer(service, run, runtime) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.id = "request-1";
    next();
  });
  app.use("/api/v1/ai", createAiRouter({
    authenticate(req, res, next) {
      req.auth = { userId: "user-1" };
      next();
    },
    resolveService: () => service,
    resolveRuntime: () => runtime
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);

  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("generate is authenticated, whitelists caller fields, and returns the service result envelope", async () => {
  let received;
  const result = { text: "ready", routing: { fallbackUsed: true } };

  await withServer({
    async generate(input) {
      received = input;
      return result;
    }
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/v1/ai/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "hello" }],
        maxOutputTokens: 32,
        model: "gemini:one-model",
        manualModel: "gemini:one-model",
        fallback: false,
        userId: "forged-user"
      })
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, data: result });
  });

  assert.equal(received.userId, "user-1");
  assert.equal(received.requestId, "request-1");
  assert.equal(received.messages[0].content, "hello");
  assert.equal(received.maxOutputTokens, 32);
  assert.equal("model" in received, false);
  assert.equal("manualModel" in received, false);
  assert.equal("fallback" in received, false);
});

test("missing AI runtime returns a clear service-unavailable response", async () => {
  await withServer(undefined, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/v1/ai/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    });

    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "AI_SERVICE_UNAVAILABLE");
  });
});

test("provider status is authenticated and never exposes secrets or endpoints", async () => {
  let modelsReady = false;
  const runtime = {
    config: { discoverOnStart: true, freeOnlyMode: true },
    async ensureModelsReady() {
      modelsReady = true;
    },
    providers: {
      get: () => undefined,
      describe: () => [
        { id: "groq", configured: true, features: ["chat"], discovery: { state: "succeeded" } },
        { id: "gemini", configured: false, features: ["chat"], unconfiguredReason: "GEMINI_API_KEY is not set", discovery: { state: "never" } }
      ]
    },
    models: {
      list: () => {
        assert.equal(modelsReady, true, "provider status waits for initial discovery");
        return [
          { ref: "groq:llama", providerId: "groq", status: "available", capabilities: {}, kind: "chat" },
          { ref: "gemini:secret-model", providerId: "gemini", status: "disabled", capabilities: {}, kind: "chat" }
        ];
      }
    }
  };

  await withServer({ async generate() {} }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/v1/ai/providers`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.policy, "free-only");
    assert.deepEqual(body.data.allowedModels, ["groq:llama"]);
    assert.equal(body.data.providers.some((provider) => provider.id === "gemini"), true);
  }, runtime);
});

test("image generation is authenticated, whitelists prompt and size, and returns the service result", async () => {
  let received;
  const result = { image: { data: "aW1hZ2U=", mimeType: "image/png" }, model: { id: "image-model:free" } };

  await withServer({
    async generateImage(input) {
      received = input;
      return result;
    }
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/v1/ai/images/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "A colorful landscape",
        size: "1024x1024",
        model: "paid-model",
        userId: "forged-user"
      })
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, data: result });
  });

  assert.equal(received.prompt, "A colorful landscape");
  assert.equal(received.size, "1024x1024");
  assert.equal(received.userId, "user-1");
  assert.equal(received.requestId, "request-1");
  assert.equal(received.requestType, "image_generation");
  assert.equal("model" in received, false);
});

test("stream returns SSE events and reports a safe post-header failure", async () => {
  await withServer({
    async *stream() {
      yield { type: "text", text: "partial" };
      throw new AppError("provider internals", 502, "AI_STREAM_INTERRUPTED", { partial: true });
    }
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/v1/ai/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(body, /event: text\ndata: \{"type":"text","text":"partial"\}/);
    assert.match(body, /event: error\ndata: /);
    assert.match(body, /"code":"AI_STREAM_INTERRUPTED"/);
    assert.doesNotMatch(body, /provider internals/);
  });
});

test("stream cancellation aborts the service signal when the client disconnects", async () => {
  let observedAbort;
  const aborted = new Promise((resolve) => {
    observedAbort = resolve;
  });
  const service = {
    async *stream(input) {
      yield { type: "text", text: "first" };
      await new Promise((resolve) => input.signal.addEventListener("abort", resolve, { once: true }));
      observedAbort(input.signal.aborted);
    }
  };

  await withServer(service, async (baseUrl) => {
    const controller = new AbortController();
    const responsePromise = fetch(`${baseUrl}/api/v1/ai/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      signal: controller.signal
    });
    const response = await responsePromise;
    const reader = response.body.getReader();
    await reader.read();
    controller.abort();

    assert.equal(await Promise.race([
      aborted,
      new Promise((resolve) => setTimeout(() => resolve(false), 1500))
    ]), true);
  });
});
