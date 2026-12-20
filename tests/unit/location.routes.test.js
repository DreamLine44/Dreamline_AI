import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createLocationRouter } from "../../src/api/routes/location.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

async function withServer({ weather, geocoder, places, userId = "user-1", role = "user" }, run) {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/location", createLocationRouter({
    authenticate(req, res, next) {
      req.auth = { userId, role };
      next();
    },
    resolveWeather: () => weather,
    resolveGeocoder: () => geocoder,
    resolvePlaces: () => places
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
        provider: "openstreetmap",
        providerMatches: [{ provider: "tomtom", label: "Banjul", attribution: "TomTom", attributionUrl: "https://tomtom.com/" }],
        ignoredProviders: ["tomtom"],
        attribution: "© OpenStreetMap contributors",
        attributionUrl: "https://www.openstreetmap.org/copyright"
      };
    }
  };
  await withServer({ geocoder }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/reverse-geocode`, { latitude: 13.454321, longitude: -16.578901 });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 13.454321, longitude: -16.578901, precise: false, forceRefresh: false });
    assert.deepEqual((await response.json()).data, {
      label: "Banjul, The Gambia",
      precision: "area",
      locality: "Banjul",
      country: "The Gambia",
      hasAlternativeMatch: true,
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
      precise: true,
      forceRefresh: true
    });
    assert.equal(response.status, 200);
    assert.deepEqual(received, {
      latitude: 13.454321,
      longitude: -16.578901,
      precise: true,
      forceRefresh: true
    });
    assert.deepEqual((await response.json()).data, { label: "12 Main Road", precision: "address" });
  });
});

test("nearby route forwards a named-place query to the free place-search provider", async () => {
  let received;
  const places = {
    defaultRadiusMeters: 1000,
    nominatim: { async searchNearby() {} },
    async searchNearby(input) {
      received = input;
      return {
        provider: "openstreetmap",
        category: input.query,
        radiusMeters: input.radiusMeters,
        results: [{
          name: "Sukuta Market",
          category: "market",
          distanceMeters: 250,
          coordinates: { latitude: 13.45, longitude: -16.58 },
          openStreetMapUrl: "https://www.openstreetmap.org/node/42",
          directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=13.45%2C-16.58"
        }],
        attribution: "© OpenStreetMap contributors",
        attributionUrl: "https://www.openstreetmap.org/copyright"
      };
    }
  };
  const timestamp = new Date().toISOString();
  await withServer({ places }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/nearby`, {
      latitude: 13.45,
      longitude: -16.58,
      accuracy: 10,
      timestamp,
      category: "places",
      query: "Sukuta Market",
      radiusMeters: 1000
    });

    assert.equal(response.status, 200);
    assert.equal(received.query, "Sukuta Market");
    assert.equal(received.radiusMeters, 1000);
    const body = await response.json();
    assert.equal(body.data.category, "Sukuta Market");
    assert.equal(body.data.results[0].name, "Sukuta Market");
    assert.equal(body.data.results[0].mapEligible, true);
    assert.equal(body.data.attribution, "© OpenStreetMap contributors");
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
      { latitude: 0, longitude: 0, precise: "yes" },
      { latitude: 0, longitude: 0, forceRefresh: "yes" }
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
      return { location: "Dakar", temperatureC: 29, provider: "open-meteo" };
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
      return {
        location: "Dakar",
        provider: "open-meteo",
        periods: [{ at: "2025-01-01T00:00:00.000Z", condition: "clear", temperatureC: 29 }]
      };
    }
  };
  await withServer({ weather }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/forecast`, { latitude: 14.72, longitude: -17.47 });
    assert.equal(response.status, 200);
    assert.deepEqual(received, { latitude: 14.72, longitude: -17.47 });
    const data = (await response.json()).data;
    assert.equal(data.location, "Dakar");
    assert.doesNotMatch(JSON.stringify(data), /open-meteo/);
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
        providers: [{ id: "google_places", attribution: "Google Maps", attributionUrl: "https://maps.google.com/" }],
        unavailableProviders: ["geoapify"],
        results: [{ name: "Example Pharmacy", provider: "google_places", providers: ["google_places"] }],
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
    const data = (await response.json()).data;
    assert.equal(data.attribution, "Google Maps");
    assert.equal(data.hasUnavailableSources, true);
    assert.deepEqual(data.attributions, [{ attribution: "Google Maps", attributionUrl: "https://maps.google.com/" }]);
    assert.deepEqual(data.mapAttributions, []);
    assert.deepEqual(data.results, [{
      name: "Example Pharmacy",
      mapEligible: false
    }]);
    assert.equal(data.provider, undefined);
    assert.equal(data.providers, undefined);
    assert.equal(data.unavailableProviders, undefined);
    assert.equal(data.attributions[0].id, undefined);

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

test("nearby route does not persist live results for later reuse", async () => {
  const timestamp = new Date().toISOString();
  let calls = 0;
  const places = {
    async searchNearby() {
      calls++;
      return {
        provider: "geoapify",
        providers: [{ id: "geoapify", attribution: "Powered by Geoapify", attributionUrl: "https://www.geoapify.com/" }],
        category: "Nearby places",
        radiusMeters: 5000,
        retrievedAt: timestamp,
        results: [{
          name: "Example Cafe",
          provider: "geoapify",
          providers: ["geoapify"],
          coordinates: { latitude: 14.72, longitude: -17.47 }
        }]
      };
    }
  };
  const location = { latitude: 14.72, longitude: -17.47, accuracy: 18, timestamp };

  await withServer({ places }, async ({ baseUrl }) => {
    const requestBody = {
      ...location,
      category: "places",
      radiusMeters: 5000,
      remember: true
    };
    const first = await post(`${baseUrl}/nearby`, requestBody);
    const second = await post(`${baseUrl}/nearby`, requestBody);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const data = (await first.json()).data;
    assert.equal(data.results[0].mapEligible, true);
    assert.equal(data.attributions[0].attribution, "Powered by Geoapify");
    assert.equal(data.provider, undefined);
    assert.equal(data.providers, undefined);
    assert.equal(data.unavailableProviders, undefined);
    assert.equal(data.results[0].provider, undefined);
    assert.equal(data.results[0].providers, undefined);
    assert.equal(calls, 2);

    const cleared = await fetch(`${baseUrl}/nearby-context`, { method: "DELETE" });
    assert.deepEqual((await cleared.json()).data, { cleared: false });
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

test("nearby provider status is limited to administrators and exposes no key material", async () => {
  const places = { provider: "google_places", apiKey: "never-return-this-key" };
  await withServer({ places, role: "admin" }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/nearby-provider`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { provider: "google_places" });
  });
});

test("location provider diagnostics expose active and fallback providers only to administrators", async () => {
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
    },
    role: "admin"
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

test("regular users cannot access location provider diagnostics", async () => {
  await withServer({}, async ({ baseUrl }) => {
    for (const path of ["/providers", "/nearby-provider"]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, "NOT_FOUND");
    }
  });
});
