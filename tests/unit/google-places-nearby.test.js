import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { GooglePlacesNearbyService } from "../../src/location/googlePlacesNearby.js";

test("Google Places nearby search uses the fresh device center and sorts places by straight-line distance", async () => {
  let requestUrl;
  let requestOptions;
  const service = new GooglePlacesNearbyService({
    apiKey: "server-only-test-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        places: [
          {
            id: "far-place-id",
            displayName: { text: "Farther Fuel" },
            formattedAddress: "2 Market Road",
            location: { latitude: 14.721, longitude: -17.47 }
          },
          {
            id: "near-place-id",
            displayName: { text: "Nearest Fuel" },
            formattedAddress: "1 Market Road",
            location: { latitude: 14.7201, longitude: -17.47 }
          }
        ]
      });
    }
  });

  test("Google Places supports the generic nearby places category", async () => {
    let requestBody;
    const service = new GooglePlacesNearbyService({
      apiKey: "test-key",
      fetchImpl: async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return Response.json({ places: [] });
      }
    });

    const result = await service.searchNearby({
      latitude: 0,
      longitude: 0,
      category: "places",
      radiusMeters: 1000
    });

    assert.ok(requestBody.includedTypes.length > 1);
    assert.equal(result.category, "Nearby places");
  });

  const result = await service.searchNearby({
    latitude: 14.72,
    longitude: -17.47,
    category: "fuel",
    radiusMeters: 1000
  });

  assert.equal(requestUrl, "https://places.googleapis.com/v1/places:searchNearby");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.redirect, "error");
  assert.equal(requestOptions.headers["X-Goog-Api-Key"], "server-only-test-key");
  assert.equal(requestOptions.headers["X-Goog-FieldMask"], "places.id,places.displayName,places.location,places.formattedAddress");
  assert.deepEqual(JSON.parse(requestOptions.body), {
    includedTypes: ["gas_station"],
    maxResultCount: 20,
    rankPreference: "DISTANCE",
    locationRestriction: {
      circle: { center: { latitude: 14.72, longitude: -17.47 }, radius: 1000 }
    }
  });
  assert.equal(result.provider, "google_places");
  assert.equal(result.attribution, "Google Maps");
  assert.deepEqual(result.results.map((place) => place.name), ["Nearest Fuel", "Farther Fuel"]);
  assert.deepEqual(result.results.map((place) => place.distanceMeters), [11, 111]);
  assert.equal(new URL(result.results[0].googleMapsUri).hostname, "www.google.com");
  assert.match(result.results[0].directionsUrl, /destination_place_id=near-place-id/);
  assert.equal(JSON.stringify(result).includes("server-only-test-key"), false);
});

test("Google Places rejects missing credentials and invalid categories before network access", async () => {
  let calls = 0;
  const service = new GooglePlacesNearbyService({
    fetchImpl: async () => {
      calls++;
      return Response.json({ places: [] });
    }
  });
  await assert.rejects(() => service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "fuel"
  }), { code: "NEARBY_SEARCH_UNAVAILABLE", statusCode: 503 });

  const configured = new GooglePlacesNearbyService({
    apiKey: "test-key",
    fetchImpl: async () => {
      calls++;
      return Response.json({ places: [] });
    }
  });
  await assert.rejects(() => configured.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "unrestricted-query",
    radiusMeters: 1000
  }), { code: "INVALID_NEARBY_SEARCH", statusCode: 400 });
  assert.equal(calls, 0);
});

test("Google Places API errors are surfaced without exposing provider response details", async () => {
  const service = new GooglePlacesNearbyService({
    apiKey: "test-key",
    fetchImpl: async () => new Response("sensitive provider body", { status: 403 })
  });
  await assert.rejects(() => service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "fuel",
    radiusMeters: 1000
  }), {
    code: "GOOGLE_PLACES_AUTH_FAILED",
    statusCode: 502,
    message: "Google Places rejected the API key or project configuration. Check GOOGLE_PLACES_API_KEY and Places API billing/access."
  });
});
