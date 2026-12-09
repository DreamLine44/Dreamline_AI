import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenStreetMapPlacesService } from "../../src/location/openStreetMapPlaces.js";

test("nearby search sends a fixed, bounded query using rounded coordinates", async () => {
  let requestUrl;
  let requestOptions;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json({
        elements: [
          {
            type: "node",
            id: 9,
            lat: 14.723,
            lon: -17.462,
            tags: { amenity: "pharmacy", name: "Farther Pharmacy" }
          },
          {
            type: "way",
            id: 8,
            center: { lat: 14.721, lon: -17.469 },
            tags: {
              amenity: "pharmacy",
              name: "Nearby Pharmacy",
              phone: "+220 1234567",
              website: "https://pharmacy.example",
              opening_hours: "Mo-Fr 09:00-17:00",
              "addr:street": "Market Road",
              "addr:housenumber": "4"
            }
          },
          { type: "node", id: 10, lat: 14.72, lon: -17.47, tags: { amenity: "pharmacy" } },
          { type: "node", id: 11, lat: 95, lon: 0, tags: { amenity: "pharmacy", name: "Bad coordinates" } }
        ]
      });
    }
  });

  const result = await service.searchNearby({
    latitude: 14.72473,
    longitude: -17.46769,
    category: "pharmacy",
    radiusMeters: 1000
  });

  assert.equal(requestUrl, "https://overpass-api.de/api/interpreter");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.redirect, "error");
  assert.equal(requestOptions.headers["Content-Type"], "application/x-www-form-urlencoded;charset=UTF-8");
  assert.match(requestOptions.headers["User-Agent"], /DreamLineAI/);
  const query = new URLSearchParams(requestOptions.body).get("data");
  assert.equal(query, '[out:json][timeout:7];nwr(around:1000,14.72473,-17.46769)[amenity~"^(pharmacy)$"];out center;');
  assert.equal(result.provider, "openstreetmap");
  assert.equal(result.category, "Pharmacy");
  assert.equal(result.radiusMeters, 1000);
  assert.ok(Number.isFinite(Date.parse(result.retrievedAt)));
  assert.deepEqual(result.results, [
    {
      name: "Nearby Pharmacy",
      category: "Pharmacy",
      distanceMeters: 438,
      coordinates: { latitude: 14.721, longitude: -17.469 },
      openStreetMapUrl: "https://www.openstreetmap.org/way/8",
      directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=14.721%2C-17.469",
      address: "4 Market Road",
      phone: "+220 1234567",
      website: "https://pharmacy.example/",
      openingHours: "Mo-Fr 09:00-17:00"
    },
    {
      name: "Farther Pharmacy",
      category: "Pharmacy",
      distanceMeters: 641,
      coordinates: { latitude: 14.723, longitude: -17.462 },
      openStreetMapUrl: "https://www.openstreetmap.org/node/9",
      directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=14.723%2C-17.462"
    }
  ]);
  assert.equal(result.attribution, "© OpenStreetMap contributors");
  assert.equal(result.attributionUrl, "https://www.openstreetmap.org/copyright");
  assert.equal(JSON.stringify(result).includes("not returned"), false);
});

test("nearby search fails over to a secondary public Overpass instance", async () => {
  const requestedUrls = [];
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      if (requestedUrls.length === 1) return new Response("unavailable", { status: 503 });
      return Response.json({ elements: [] });
    }
  });

  const result = await service.searchNearby({
    latitude: 14.72473,
    longitude: -17.46769,
    category: "pharmacy"
  });

  assert.deepEqual(requestedUrls, [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
  ]);
  assert.deepEqual(result.results, []);
});

test("nearby search rejects unsupported categories, coordinates and radii before network access", async () => {
  let called = false;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async () => {
      called = true;
      return Response.json({ elements: [] });
    }
  });

  test("expanded nearby categories use bounded fixed filters", async () => {
    let query;
    const service = new OpenStreetMapPlacesService({
      fetchImpl: async (url, options) => {
        query = new URLSearchParams(options.body).get("data");
        return Response.json({ elements: [] });
      }
    });

    await service.searchNearby({
      latitude: 14.72473,
      longitude: -17.46769,
      category: "transit",
      radiusMeters: 2000
    });
    assert.match(query, /around:2000,14\.72473,-17\.46769/);
    assert.match(query, /\[railway~"\^\(station\)\$"\]/);
    assert.match(query, /\[amenity~"\^\(bus_station\)\$"\]/);
    assert.match(query, /\[public_transport~"\^\(station\)\$"\]/);

    await service.searchNearby({
      latitude: 0,
      longitude: 0,
      category: "hospitals",
      radiusMeters: 2000
    });
    assert.match(query, /around:2000,0,0/);
    assert.match(query, /\[amenity~"\^\(hospital\)\$"\]/);
  });

  for (const input of [
    { latitude: 0, longitude: 0, category: 'food"];way;out;' },
    { latitude: 91, longitude: 0, category: "pharmacy" },
    { latitude: 0, longitude: 0, category: "pharmacy", radiusMeters: 50 }
  ]) {
    await assert.rejects(() => service.searchNearby(input), {
      code: "INVALID_NEARBY_SEARCH",
      statusCode: 400
    });
  }
  assert.equal(called, false);
});

test("nearby search maps provider errors and malformed data safely", async () => {
  let rateLimitRequests = 0;
  const rateLimited = new OpenStreetMapPlacesService({
    fetchImpl: async () => {
      rateLimitRequests += 1;
      return new Response("private details", { status: 429 });
    }
  });
  await assert.rejects(() => rateLimited.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "food"
  }), {
    code: "NEARBY_SEARCH_RATE_LIMITED",
    statusCode: 429,
    message: "OpenStreetMap is rate-limiting nearby searches. Please try again later."
  });
  assert.equal(rateLimitRequests, 1, "do not retry a public-service rate limit on another mirror");

  const remarked = new OpenStreetMapPlacesService({
    fetchImpl: async () => Response.json({ remark: "runtime error: query timed out", elements: [] })
  });
  await assert.rejects(() => remarked.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "food"
  }), {
    code: "NEARBY_SEARCH_INVALID_RESPONSE",
    statusCode: 502
  });
});
