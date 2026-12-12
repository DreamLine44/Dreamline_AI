import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createLocationRouter } from "../../src/api/routes/location.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";
import { NearbyResearchCache } from "../../src/location/NearbyResearchCache.js";

async function withServer({ weather, geocoder, places, nearbyCache, userId = "user-1" }, run) {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/location", createLocationRouter({
    authenticate(req, res, next) {
      req.auth = { userId };
      next();
    },
    resolveWeather: () => weather,
    resolveGeocoder: () => geocoder,
    resolvePlaces: () => places,
    resolveNearbyCache: () => nearbyCache
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/location`;
  try {
    await run({ baseUrl });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body)
});

test("reverse-geocode route forwards valid coordinates and returns only an approximate place", async () => {
  let received;
  const geocoder = {
    async reverseGeocode(input) {
      received = input;
      return {
        label: "Banjul, The Gambia",
        precision: "area",
        locality: "Banjul",
        country: "The Gambia",
        attribution: "© OpenStreetMap contributors",
        attributionUrl: "https://www.openstreetmap.org/copyright"
      };
    }
  };
  await withServer({ geocoder }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/reverse-geocode`, { latitude: 13.454321, longitude: -16.578901 });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 13.454321, longitude: -16.578901, precise: false });
    assert.deepEqual((await response.json()).data, {
      label: "Banjul, The Gambia",
      precision: "area",
      locality: "Banjul",
      country: "The Gambia",
      attribution: "© OpenStreetMap contributors",
      attributionUrl: "https://www.openstreetmap.org/copyright"
    });
  });
});

test("reverse-geocode route forwards an explicit precise lookup choice", async () => {
  let received;
  const geocoder = {
    async reverseGeocode(input) {
      received = input;
      return { label: "12 Main Road", precision: "address" };
    }
  };
  await withServer({ geocoder }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/reverse-geocode`, {
      latitude: 13.454321,
      longitude: -16.578901,
      precise: true
    });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 13.454321, longitude: -16.578901, precise: true });
    assert.deepEqual((await response.json()).data, { label: "12 Main Road", precision: "address" });
  });
});

test("reverse-geocode route validates coordinates and rejects unsupported payload fields", async () => {
  let called = false;
  const geocoder = {
    async reverseGeocode() {
      called = true;
      return {};
    }
  };
  await withServer({ geocoder }, async ({ baseUrl }) => {
    for (const body of [
      { latitude: 91, longitude: 0 },
      { latitude: 0, longitude: "0" },
      { latitude: 0, longitude: 0, accuracy: 10 },
      { latitude: 0, longitude: 0, precise: "yes" }
    ]) {
      const response = await post(`${baseUrl}/reverse-geocode`, body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "INVALID_LOCATION");
    }
    assert.equal(called, false);
  });
});

test("reverse-geocode route reports missing service configuration", async () => {
  await withServer({ geocoder: null }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/reverse-geocode`, { latitude: 0, longitude: 0 });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "REVERSE_GEOCODE_UNAVAILABLE");
  });
});

test("weather route returns provider data for authenticated, valid coordinates", async () => {
  let received;
  const weather = {
    configured: true,
    async currentWeather(coordinates) {
      received = coordinates;
      return { location: "Dakar", temperatureC: 29 };
    }
  };
  await withServer({ weather }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/weather`, { latitude: 14.7, longitude: -17.4 });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 14.7, longitude: -17.4 });
    assert.deepEqual((await response.json()).data, { location: "Dakar", temperatureC: 29 });
  });
});

test("weather route validates coordinates and rejects unsupported payload fields", async () => {
  let called = false;
  const weather = {
    configured: true,
    async currentWeather() {
      called = true;
      return {};
    }
  };
  await withServer({ weather }, async ({ baseUrl }) => {
    for (const body of [
      { latitude: 91, longitude: 0 },
      { latitude: 0, longitude: "0" },
      { latitude: 0, longitude: 0, accuracy: 10 }
    ]) {
      const response = await post(`${baseUrl}/weather`, body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "INVALID_LOCATION");
    }
    assert.equal(called, false);
  });
});

test("weather route reports missing provider configuration", async () => {
  await withServer({ weather: { configured: false } }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/weather`, { latitude: 0, longitude: 0 });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "WEATHER_UNAVAILABLE");
  });
});

test("forecast route is bounded, explicit and authenticated", async () => {
  let received;
  const weather = {
    configured: true,
    async forecast(input) {
      received = input;
      return { location: "Dakar", periods: [{ at: "2025-01-01T00:00:00.000Z", condition: "clear", temperatureC: 29 }] };
    }
  };
  await withServer({ weather }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/forecast`, { latitude: 14.72, longitude: -17.47 });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 14.72, longitude: -17.47 });
    assert.equal((await response.json()).data.location, "Dakar");
  });
});

test("nearby route accepts only supported categories and bounded radii", async () => {
  let received;
  const places = {
    provider: "google_places",
    async searchNearby(input) {
      received = input;
      return {
        provider: "google_places",
        category: "Pharmacy",
        radiusMeters: 1000,
        results: [],
        attribution: "Google Maps",
        attributionUrl: "https://maps.google.com/"
      };
    }
  };
  const timestamp = new Date().toISOString();
  await withServer({ places }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/nearby`, {
      latitude: 14.72,
      longitude: -17.47,
      accuracy: 18,
      timestamp,
      category: "pharmacy",
      radiusMeters: 1000
    });
    assert.equal(response.status, 200);
    assert.deepEqual({
      latitude: received.latitude,
      longitude: received.longitude,
      category: received.category,
      radiusMeters: received.radiusMeters
    }, {
      latitude: 14.72,
      longitude: -17.47,
      category: "pharmacy",
      radiusMeters: 1000
    });
    assert.ok(received.signal instanceof AbortSignal);
    assert.equal((await response.json()).data.attribution, "Google Maps");

    const generic = await post(`${baseUrl}/nearby`, {
      latitude: 14.72,
      longitude: -17.47,
      accuracy: 18,
      timestamp,
      category: "places",
      radiusMeters: 2000
    });
    assert.equal(generic.status, 200);
    assert.equal(received.category, "places");

    for (const body of [
      { latitude: 0, longitude: 0, category: "unknown" },
      { latitude: 0, longitude: 0, category: "pharmacy", radiusMeters: 25000 },
      { latitude: 0, longitude: 0, category: "food", query: "anything" }
    ]) {
      const invalid = await post(`${baseUrl}/nearby`, body);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.code, "INVALID_NEARBY_SEARCH");
    }
  });
});

test("generic surroundings research is cached per account and can be cleared", async () => {
  const nearbyCache = new NearbyResearchCache();
  const timestamp = new Date().toISOString();
  const result = {
    provider: "openstreetmap",
    category: "Nearby places",
    radiusMeters: 5000,
    retrievedAt: timestamp,
    results: [{ name: "Market" }],
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright"
  };
  const places = { async searchNearby() { return result; } };
  const location = { latitude: 14.72, longitude: -17.47, accuracy: 18, timestamp };

  await withServer({ places, nearbyCache }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/nearby`, {
      ...location,
      category: "places",
      radiusMeters: 5000,
      remember: true
    });
    assert.equal(response.status, 200);
    assert.equal(nearbyCache.get({
      userId: "user-1",
      location,
      category: "places",
      radiusMeters: 5000
    }), result);

    const cleared = await fetch(`${baseUrl}/nearby-context`, { method: "DELETE" });
    assert.deepEqual((await cleared.json()).data, { cleared: true });
    assert.equal(nearbyCache.get({
      userId: "user-1",
      location,
      category: "places",
      radiusMeters: 5000
    }), null);
  });
});

test("nearby route rejects stale and imprecise fixes before calling the places provider", async () => {
  let calls = 0;
  const places = {
    async searchNearby() {
      calls++;
      return { results: [] };
    }
  };
  await withServer({ places }, async ({ baseUrl }) => {
    const accurate = {
      latitude: 14.72,
      longitude: -17.47,
      accuracy: 25,
      timestamp: new Date().toISOString(),
      category: "fuel",
      radiusMeters: 1000
    };
    const inaccurate = await post(`${baseUrl}/nearby`, { ...accurate, accuracy: 101 });
    assert.equal(inaccurate.status, 422);
    assert.equal((await inaccurate.json()).error.code, "LOCATION_TOO_IMPRECISE");

    const stale = await post(`${baseUrl}/nearby`, {
      ...accurate,
      timestamp: new Date(Date.now() - 3 * 60 * 1000).toISOString()
    });
    assert.equal(stale.status, 400);
    assert.equal((await stale.json()).error.code, "STALE_LOCATION_CONTEXT");
    assert.equal(calls, 0);
  });
});

test("nearby provider status exposes no key material", async () => {
  const places = { provider: "google_places", apiKey: "never-return-this-key" };
  await withServer({ places }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/nearby-provider`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { provider: "google_places" });
  });
});

test("location provider diagnostics expose active and fallback providers without credentials", async () => {
  await withServer({
    weather: { provider: "openweather", fallbackProvider: "open-meteo" },
    places: {
      provider: "google_places",
      fallbackProvider: null,
      apiKey: "never-return-this-key",
      providerStatuses: [
        { id: "geoapify", configured: false },
        { id: "locationiq", configured: false },
        { id: "tomtom", configured: false },
        { id: "google_places", configured: true }
      ]
    },
    geocoder: {
      reverseProvider: "geoapify",
      reverseProviderStatuses: [
        { id: "geoapify", configured: true },
        { id: "locationiq", configured: true },
        { id: "tomtom", configured: false }
      ]
    }
  }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/providers`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, {
      weather: { provider: "openweather", fallbackProvider: "open-meteo" },
      nearby: {
        provider: "google_places",
        fallbackProvider: null,
        providers: [
          { id: "geoapify", configured: false },
          { id: "locationiq", configured: false },
          { id: "tomtom", configured: false },
          { id: "google_places", configured: true }
        ]
      },
      reverseGeocoding: {
        provider: "geoapify",
        providers: [
          { id: "geoapify", configured: true },
          { id: "locationiq", configured: true },
          { id: "tomtom", configured: false }
        ]
      }
    });
  });
});
