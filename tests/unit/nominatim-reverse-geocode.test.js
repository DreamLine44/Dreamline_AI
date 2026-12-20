import assert from "node:assert/strict";
import test from "node:test";
import { NominatimReverseGeocodeService } from "../../src/location/nominatimReverseGeocode.js";

function response(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

test("Nominatim precise reverse geocoding returns street data and attribution", async () => {
  let request;
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    now: () => 10_000,
    async fetchImpl(url, options) {
      request = { url: new URL(url), options };
      return response({
        address: {
          house_number: "12",
          road: "Main Road",
          neighbourhood: "Central",
          city: "Banjul",
          country: "The Gambia",
          country_code: "gm"
        }
      });
    }
  });

  const result = await service.reverseGeocode({
    latitude: 13.454321,
    longitude: -16.578901,
    precise: true
  });

  assert.equal(request.url.searchParams.get("lat"), "13.454321");
  assert.equal(request.url.searchParams.get("lon"), "-16.578901");
  assert.equal(request.url.searchParams.get("zoom"), "18");
  assert.match(request.options.headers["User-Agent"], /^DreamLineAI\//);
  assert.deepEqual(result, {
    label: "12 Main Road, Central, Banjul, The Gambia",
    precision: "address",
    provider: "openstreetmap",
    plusCode: "7C55FC3C+PC",
    locality: "Banjul",
    street: "12 Main Road",
    houseNumber: "12",
    neighbourhood: "Central",
    country: "The Gambia",
    countryCode: "GM",
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright"
  });
});

test("Nominatim approximate lookups round coordinates and do not return a street", async () => {
  let requestUrl;
  const service = new NominatimReverseGeocodeService({
    rateLimitState: { lastRequestAt: Number.NEGATIVE_INFINITY },
    now: () => 10_000,
    async fetchImpl(url) {
      requestUrl = new URL(url);
      return response({
        address: {
          road: "Main Road",
          neighbourhood: "Sukuta",
          state: "West Coast Region",
          country: "The Gambia"
        }
      });
    }
  });

  const result = await service.reverseGeocode({
    latitude: 13.454321,
    longitude: -16.578901,
    precise: false
  });

  assert.equal(requestUrl.searchParams.get("lat"), "13.454");
  assert.equal(requestUrl.searchParams.get("lon"), "-16.579");
  assert.equal(requestUrl.searchParams.get("zoom"), "14");
  assert.equal(result.precision, "area");
  assert.equal(result.street, undefined);
  assert.equal(result.label, "Sukuta, West Coast Region, The Gambia");
  assert.equal(result.neighbourhood, "Sukuta");
});

test("Nominatim rejects invalid coordinates and enforces the application request interval", async () => {
  let calls = 0;
  const rateLimitState = { lastRequestAt: 10_000 };
  const service = new NominatimReverseGeocodeService({
    rateLimitState,
    now: () => 10_500,
    async fetchImpl() {
      calls++;
      return response({ address: { city: "Banjul" } });
    }
  });

  await assert.rejects(service.reverseGeocode({ latitude: 91, longitude: 0 }), { code: "INVALID_LOCATION" });
  await assert.rejects(service.reverseGeocode({ latitude: 0, longitude: 0 }), { code: "REVERSE_GEOCODE_RATE_LIMITED" });
  assert.equal(calls, 0);
});
