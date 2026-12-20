import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { AppError } from "../../src/core/errors/AppError.js";
import {
  createProviderAwareLocationLimiter,
  nearbyProviderCandidates,
  reverseGeocodeProviderCandidates
} from "../../src/location/providerRateLimit.js";

test("nearby provider limits exclude TomTom for searches within the closest kilometre", () => {
  const service = {
    defaultRadiusMeters: 1000,
    providerStatuses: [
      { id: "geoapify", configured: true },
      { id: "tomtom", configured: true }
    ]
  };
  assert.deepEqual(nearbyProviderCandidates(service, 500), ["geoapify"]);
  assert.deepEqual(nearbyProviderCandidates(service, 1000), ["geoapify"]);
  assert.deepEqual(nearbyProviderCandidates(service, 2000), ["geoapify", "tomtom"]);
});

test("named-place searches use the OpenStreetMap request limit", () => {
  const service = { nominatim: { async searchNearby() {} } };
  assert.deepEqual(nearbyProviderCandidates(service, 5000, "Sukuta Market"), ["openstreetmap"]);
  assert.deepEqual(nearbyProviderCandidates(service, 5000, "  "), []);
});

test("reverse-geocoding limits account for the configured OpenStreetMap fallback", () => {
  assert.deepEqual(reverseGeocodeProviderCandidates({
    reverseProviderStatuses: [
      { id: "geoapify", configured: true },
      { id: "openstreetmap", configured: true }
    ]
  }), ["geoapify", "openstreetmap"]);
});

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

test("location route limits delegate to the shared quota store when wired", async () => {
  const counts = new Map();
  const sharedQuota = {
    async consumeUserHourly({ userId, provider, limit }) {
      const key = `${userId}:${provider}`;
      const used = counts.get(key) ?? 0;
      if (used >= limit) throw new AppError("Hourly location limit reached.", 429, "LOCATION_USER_RATE_LIMITED");
      counts.set(key, used + 1);
    }
  };
  const apps = [express(), express()];
  const servers = apps.map((app) => {
    app.locals.locationProviderQuota = sharedQuota;
    app.use((req, _res, next) => {
      req.auth = { userId: "shared-user" };
      next();
    });
    app.get("/", createProviderAwareLocationLimiter({
      resolveProvider: () => ["geoapify", "tomtom"]
    }), (_req, res) => res.sendStatus(204));
    app.use((error, _req, res, _next) => {
      res.status(error.statusCode ?? 500).json({ code: error.code });
    });
    return app.listen(0);
  });

  try {
    for (let request = 0; request < 10; request++) {
      const server = servers[request % servers.length];
      const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
      assert.equal(response.status, 204);
    }
    const response = await fetch(`http://127.0.0.1:${servers[0].address().port}/`);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, "LOCATION_USER_RATE_LIMITED");
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
});
