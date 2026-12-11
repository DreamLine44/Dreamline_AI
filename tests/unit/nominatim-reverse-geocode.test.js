import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { NominatimReverseGeocodeService } from "../../src/location/nominatimReverseGeocode.js";

test("reverse geocoding sends three-decimal coordinates and returns an approximate, attributed label", async () => {
  let requestUrl;
  let requestOptions;
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        display_name: "Private street and house number",
        address: {
          city: "Banjul",
          state: "Banjul",
          country: "The Gambia",
          country_code: "gm",
          road: "Private street",
          house_number: "12"
        }
      });
    }
  });

  const result = await service.reverseGeocode({ latitude: 13.454321, longitude: -16.578901 });
  const url = new URL(requestUrl);
  assert.equal(url.origin + url.pathname, "https://nominatim.openstreetmap.org/reverse");
  assert.equal(url.searchParams.get("format"), "jsonv2");
  assert.equal(url.searchParams.get("lat"), "13.454");
  assert.equal(url.searchParams.get("lon"), "-16.579");
  assert.equal(url.searchParams.get("zoom"), "14");
  assert.equal(url.searchParams.get("addressdetails"), "1");
  assert.equal(requestOptions.method, "GET");
  assert.match(requestOptions.headers["User-Agent"], /DreamLineAI/);
  assert.deepEqual(result, {
    label: "Banjul, The Gambia",
    precision: "area",
    locality: "Banjul",
    region: "Banjul",
    country: "The Gambia",
    countryCode: "GM",
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright"
  });
  assert.equal(JSON.stringify(result).includes("Private street"), false);
});

test("reverse geocoding identifies county results as administrative areas, not localities", async () => {
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => Response.json({
      address: {
        county: "Kombo South",
        state: "West Coast Division",
        country: "The Gambia"
      }
    })
  });

  const result = await service.reverseGeocode({ latitude: 13.454321, longitude: -16.578901 });

  assert.equal(result.label, "Kombo South, West Coast Division, The Gambia");
  assert.equal(result.locality, undefined);
  assert.equal(result.administrativeArea, "Kombo South");
});

test("precise reverse geocoding sends unrounded coordinates and returns only provider-supplied address parts", async () => {
  let requestUrl;
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async (url) => {
      requestUrl = url;
      return Response.json({
        address: {
          house_number: "12",
          road: "Main Road",
          neighbourhood: "Central",
          city: "Banjul",
          country: "The Gambia"
        }
      });
    }
  });

  const result = await service.reverseGeocode({ latitude: 13.454321, longitude: -16.578901, precise: true });
  const url = new URL(requestUrl);
  assert.equal(url.searchParams.get("lat"), "13.454321");
  assert.equal(url.searchParams.get("lon"), "-16.578901");
  assert.equal(url.searchParams.get("zoom"), "18");
  assert.equal(result.label, "12 Main Road, Central, Banjul, The Gambia");
  assert.equal(result.precision, "address");
});

test("precise reverse geocoding does not claim an address when no street is mapped", async () => {
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => Response.json({
      address: {
        house_number: "12",
        city: "Banjul",
        country: "The Gambia"
      }
    })
  });

  const result = await service.reverseGeocode({
    latitude: 13.454321,
    longitude: -16.578901,
    precise: true
  });

  assert.equal(result.label, "Banjul, The Gambia");
  assert.equal(result.precision, "area");
  assert.equal(result.street, undefined);
});

test("reverse geocoding rejects invalid coordinates before network access", async () => {
  let called = false;
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => {
      called = true;
      return Response.json({});
    }
  });
  await assert.rejects(() => service.reverseGeocode({ latitude: 91, longitude: 0 }), {
    code: "INVALID_LOCATION",
    statusCode: 400
  });
  await assert.rejects(() => service.reverseGeocode({ latitude: 0, longitude: 0, precise: "yes" }), {
    code: "INVALID_LOCATION_PRECISION",
    statusCode: 400
  });
  assert.equal(called, false);
});

test("reverse geocoding maps rate limits and invalid responses safely", async () => {
  const limited = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => new Response("private response details", { status: 429 })
  });
  await assert.rejects(() => limited.reverseGeocode({ latitude: 0, longitude: 0 }), {
    code: "REVERSE_GEOCODE_RATE_LIMITED",
    statusCode: 429
  });

  const malformed = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => Response.json({ address: { road: "Private street" } })
  });
  await assert.rejects(() => malformed.reverseGeocode({ latitude: 0, longitude: 0 }), {
    code: "REVERSE_GEOCODE_NOT_FOUND",
    statusCode: 404
  });
});

test("reverse geocoding enforces one request per second across the application", async () => {
  let now = 1000;
  let calls = 0;
  const service = new NominatimReverseGeocodeService({
    now: () => now,
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    fetchImpl: async () => {
      calls += 1;
      return Response.json({ address: { country: "The Gambia" } });
    }
  });
  await service.reverseGeocode({ latitude: 0, longitude: 0 });
  await assert.rejects(() => service.reverseGeocode({ latitude: 0, longitude: 0 }), {
    code: "REVERSE_GEOCODE_RATE_LIMITED",
    statusCode: 429
  });
  now += 1000;
  await service.reverseGeocode({ latitude: 0, longitude: 0 });
  assert.equal(calls, 2);
});
