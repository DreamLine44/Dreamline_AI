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
      return Response.json({
        elements: [{
          type: "node",
          id: 21,
          lat: 14.72473,
          lon: -17.46769,
          tags: { amenity: "pharmacy", name: "Secondary Pharmacy" }
        }]
      });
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
  assert.deepEqual(result.results.map((place) => place.name), ["Secondary Pharmacy"]);
});

test("nearby search tries Photon when Overpass succeeds but has no named matches", async () => {
  const requestedUrls = [];
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      if (requestedUrls.length <= 2) return Response.json({ elements: [] });
      return Response.json({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          geometry: { type: "Point", coordinates: [-17.46769, 14.72473] },
          properties: {
            osm_type: "N",
            osm_id: 25,
            name: "Photon Pharmacy",
            osm_key: "amenity",
            osm_value: "pharmacy"
          }
        }]
      });
    }
  });

  const result = await service.searchNearby({
    latitude: 14.72473,
    longitude: -17.46769,
    category: "pharmacy",
    radiusMeters: 1000
  });

  assert.equal(requestedUrls[0], "https://overpass-api.de/api/interpreter");
  assert.equal(requestedUrls[1], "https://overpass.kumi.systems/api/interpreter");
  assert.ok(requestedUrls[2].startsWith("https://photon.komoot.io/api/"));
  assert.deepEqual(result.results.map((place) => place.name), ["Photon Pharmacy"]);
});

test("nearby fuel search falls back to bounded Photon results when Overpass is unavailable", async () => {
  const requestedUrls = [];
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      if (requestedUrls.length === 1) return new Response("capacity exceeded", { status: 502 });
      if (requestedUrls.length === 2) {
        return new Response("<html>Overpass database unavailable</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" }
        });
      }
      return Response.json({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0.005, 0] },
            properties: {
              osm_type: "N",
              osm_id: 22,
              name: "Farther Fuel",
              osm_key: "amenity",
              osm_value: "fuel"
            }
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0.0005, 0] },
            properties: {
              osm_type: "W",
              osm_id: 23,
              name: "Nearby Fuel",
              osm_key: "amenity",
              osm_value: "fuel",
              street: "Market Road",
              housenumber: "4"
            }
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0.0005, 0] },
            properties: {
              osm_type: "N",
              osm_id: 24,
              name: "Nearby Pharmacy",
              osm_key: "amenity",
              osm_value: "pharmacy"
            }
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0.02, 0] },
            properties: {
              osm_type: "N",
              osm_id: 25,
              name: "Fuel outside requested radius",
              osm_key: "amenity",
              osm_value: "fuel"
            }
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [0.0008, 0] },
            properties: {
              osm_type: "N",
              osm_id: 26,
              osm_key: "amenity",
              osm_value: "fuel"
            }
          }
        ]
      });
    }
  });

  const result = await service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "fuel",
    radiusMeters: 1000
  });

  assert.equal(requestedUrls.length, 3);
  assert.match(requestedUrls[2], /^https:\/\/photon\.komoot\.io\/api\/\?/);
  const photonUrl = new URL(requestedUrls[2]);
  assert.equal(photonUrl.searchParams.get("q"), "fuel");
  assert.equal(photonUrl.searchParams.get("osm_tag"), "amenity:fuel");
  assert.deepEqual(result.results.map(({ name }) => name), [
    "Nearby Fuel",
    "Unnamed fuel station",
    "Farther Fuel"
  ]);
  assert.equal(result.results[0].category, "Fuel station");
  assert.equal(result.results[0].openStreetMapUrl, "https://www.openstreetmap.org/way/23");
  assert.equal(result.results[0].address, "4 Market Road");
  assert.ok(result.results.every(({ distanceMeters }) => distanceMeters <= 1000));
});

test("fuel searches include mapped unnamed stations with an explicit generic label", async () => {
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async () => Response.json({
      elements: [
        { type: "node", id: 41, lat: 0.001, lon: 0, tags: { amenity: "fuel" } },
        { type: "node", id: 42, lat: 0.002, lon: 0, tags: { amenity: "pharmacy" } }
      ]
    })
  });

  const result = await service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "fuel",
    radiusMeters: 1000
  });

  assert.deepEqual(result.results.map(({ name }) => name), ["Unnamed fuel station"]);
  assert.equal(result.results[0].openStreetMapUrl, "https://www.openstreetmap.org/node/41");
});

test("generic nearby-place searches include mapped categories and preserve each result type", async () => {
  let query;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url, options) => {
      query = new URLSearchParams(options.body).get("data");
      return Response.json({
        elements: [
          {
            type: "node",
            id: 31,
            lat: 0.0005,
            lon: 0,
            tags: { amenity: "fuel", name: "Local Fuel" }
          },
          {
            type: "node",
            id: 32,
            lat: 0,
            lon: 0.001,
            tags: { shop: "supermarket", name: "Local Market" }
          },
          {
            type: "node",
            id: 33,
            lat: 0,
            lon: 0.01,
            tags: { amenity: "pharmacy", name: "Outside radius", "addr:city": "Test" }
          }
        ]
      });
    }
  });

  const result = await service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "places",
    radiusMeters: 500
  });

  assert.match(query, /\[amenity~"\^\(pharmacy\|restaurant\|cafe\|fast_food\|fuel/);
  assert.match(query, /\[shop~"\^\(supermarket\|convenience\|mall\|department_store\)\$"\]/);
  assert.deepEqual(result.results.map(({ name, category }) => ({ name, category })), [
    { name: "Local Fuel", category: "Fuel station" },
    { name: "Local Market", category: "Groceries" }
  ]);
});

test("generic Photon fallback searches mapped tourism lodging tags when Overpass is unavailable", async () => {
  const photonUrls = [];
  let activeRequests = 0;
  let maximumActiveRequests = 0;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url) => {
      const requestUrl = new URL(String(url));
      if (requestUrl.hostname !== "photon.komoot.io") {
        return new Response("Overpass unavailable", { status: 503 });
      }
      photonUrls.push(requestUrl);
      activeRequests++;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, 2));
      activeRequests--;
      if (requestUrl.searchParams.get("q") !== "hotel") {
        return Response.json({ type: "FeatureCollection", features: [] });
      }
      return Response.json({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          geometry: { type: "Point", coordinates: [0.001, 0] },
          properties: {
            osm_type: "N",
            osm_id: 44,
            name: "Mapped Guest House",
            osm_key: "tourism",
            osm_value: "guest_house"
          }
        }]
      });
    }
  });

  const result = await service.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "places",
    radiusMeters: 500
  });

  const hotelSearch = photonUrls.find((url) => url.searchParams.get("q") === "hotel");
  assert.ok(hotelSearch);
  assert.equal(hotelSearch.searchParams.get("osm_tag"), "tourism:hotel");
  assert.equal(hotelSearch.searchParams.getAll("osm_tag").includes("tourism:guest_house"), true);
  assert.ok(maximumActiveRequests <= 3, "Photon fallback must bound concurrent public API requests");
  assert.deepEqual(result.results.map(({ name, category }) => ({ name, category })), [
    { name: "Mapped Guest House", category: "Hotels and lodging" }
  ]);
});

test("nearby search rejects unsupported categories, coordinates and radii before network access", async () => {
  let called = false;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async () => {
      called = true;
      return Response.json({ elements: [] });
    }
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

test("nearby search cancellation does not fall through to another public endpoint", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (_url, options) => {
      calls++;
      assert.equal(options.signal.aborted, true);
      throw new Error("cancelled");
    }
  });

  await assert.rejects(
    service.searchNearby({
      latitude: 13.45,
      longitude: -16.58,
      category: "places",
      signal: controller.signal
    }),
    (error) => error.code === "REQUEST_CANCELLED"
  );
  assert.equal(calls, 1);
});

test("expanded nearby categories use bounded fixed filters", async () => {
  let query;
  const service = new OpenStreetMapPlacesService({
    fetchImpl: async (url, options) => {
      query = new URLSearchParams(options.body).get("data");
      const coordinates = query.match(/around:\d+,(-?[\d.]+),(-?[\d.]+)/);
      return Response.json({
        elements: [{
          type: "node",
          id: 26,
          lat: Number(coordinates[1]),
          lon: Number(coordinates[2]),
          tags: {
            amenity: query.includes("hospital") ? "hospital" : "bus_station",
            name: "Mapped category result"
          }
        }]
      });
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
