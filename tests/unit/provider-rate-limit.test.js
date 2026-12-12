import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createProviderAwareLocationLimiter } from "../../src/location/providerRateLimit.js";

test("nearby limits use all fallback providers and are shared across API routes", async () => {
  const app = express();
  app.use((req, _res, next) => {
    req.auth = { userId: "provider-limit-test-user" };
    next();
  });
  const firstLimiter = createProviderAwareLocationLimiter({
    resolveProvider: () => ["geoapify", "tomtom"]
  });
  const secondLimiter = createProviderAwareLocationLimiter({
    resolveProvider: () => ["geoapify", "tomtom"]
  });
  app.get("/nearby", firstLimiter, (_req, res) => res.sendStatus(204));
  app.get("/chat-nearby", secondLimiter, (_req, res) => res.sendStatus(204));
  app.use((error, _req, res, _next) => {
    res.status(error.statusCode ?? 500).json({ code: error.code });
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (let request = 0; request < 10; request++) {
      assert.equal((await fetch(`${baseUrl}/nearby`)).status, 204);
    }
    assert.equal((await fetch(`${baseUrl}/chat-nearby`)).status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
