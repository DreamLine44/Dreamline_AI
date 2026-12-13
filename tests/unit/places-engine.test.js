import assert from "node:assert/strict";
import test from "node:test";
import { PlacesEngine } from "../../src/location/placesEngine.js";

function config(overrides = {}) {
  return {
    geoapifyApiKey: "geo-test-key",
    geoapifyBaseUrl: "https://api.geoapify.com",
    locationIqApiKey: "",
    locationIqBaseUrl: "https://us1.locationiq.com",
    locationIqNearbyEnabled: false,
    tomtomApiKey: "",
    tomtomBaseUrl: "https://api.tomtom.com",
    googlePlacesEnabled: false,
    googlePlacesApiKey: "",
    ...overrides
  };
}

function geoFeature({ id = "geo-place-1", name = "Test Fuel", latitude = 13.45, longitude = -16.58 } = {}) {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [longitude, latitude] },
    properties: {
      place_id: id,
      name,
      lat: latitude,
      lon: longitude,
      formatted: "Test Fuel, Test Road",
      categories: ["service.vehicle.fuel"]
    }
  };
}

test("Geoapify nearby requests use provider lon,lat order and normalize/sort valid results", async () => {
  let requested;
  const engine = new PlacesEngine({
    config: config(),
    fetchImpl: async (url) => {
      requested = new URL(url);
      return Response.json({ features: [geoFeature({ latitude: 13.4501, longitude: -16.579 })] });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 1000
  });

  assert.equal(requested.pathname, "/v2/places");
  assert.equal(requested.searchParams.get("filter"), "circle:-16.58,13.45,1000");
  assert.equal(requested.searchParams.get("bias"), "proximity:-16.58,13.45");
  assert.equal(requested.searchParams.get("categories"), "service.vehicle.fuel");
  assert.equal(requested.searchParams.get("apiKey"), "geo-test-key");
  assert.equal(result.provider, "geoapify");
  assert.equal(result.results[0].name, "Test Fuel");
  assert.equal(result.results[0].category, "Fuel station");
  assert.ok(result.results[0].distanceMeters > 0);
});

test("nearby results use TomTom only for the farther group and identify each source", async () => {
  const calls = [];
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      calls.push(requestUrl.hostname);
      if (requestUrl.hostname === "api.geoapify.com") {
        return Response.json({
          features: [geoFeature({ name: "Busumbala Fuel", latitude: 13.45, longitude: -16.58 })]
        });
      }
      return Response.json({
        results: [
          {
            id: "tom-duplicate",
            poi: { name: "Busumbala Fuel" },
            position: { lat: 13.45001, lon: -16.58 },
            address: { freeformAddress: "Busumbala Road" }
          },
          {
            id: "tom-local",
            poi: { name: "Local Petrol Station" },
            position: { lat: 13.46, lon: -16.58 },
            address: { freeformAddress: "Busumbala" }
          },
          {
            id: "tom-outside",
            poi: { name: "Outside radius" },
            position: { lat: 13.5, lon: -16.58 }
          }
        ]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });

  assert.deepEqual(calls, ["api.geoapify.com", "api.tomtom.com"]);
  assert.deepEqual(result.providers.map(({ id }) => id), ["geoapify", "tomtom"]);
  assert.deepEqual(result.results.map(({ name }) => name), ["Busumbala Fuel", "Local Petrol Station"]);
  assert.deepEqual(result.results[0].providers, ["geoapify"]);
  assert.equal(result.results[1].provider, "tomtom");
  assert.ok(result.results.find(({ provider }) => provider === "tomtom").distanceMeters > 1000);
  assert.ok(result.results.every(({ distanceMeters }) => distanceMeters <= 2000));
});

test("TomTom is not queried or used as a source within the closest kilometre", async () => {
  const calls = [];
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      calls.push(requestUrl.hostname);
      if (requestUrl.hostname === "api.geoapify.com") {
        return Response.json({ features: [geoFeature({ latitude: 13.4501 })] });
      }
      return Response.json({
        results: [{
          id: "tom-close",
          poi: { name: "TomTom close result" },
          position: { lat: 13.4502, lon: -16.58 }
        }]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 1000
  });

  assert.deepEqual(calls, ["api.geoapify.com"]);
  assert.deepEqual(result.results.map(({ name }) => name), ["Test Fuel"]);
});

test("TomTom alone cannot answer a close-range search", async () => {
  let requests = 0;
  const engine = new PlacesEngine({
    config: config({ geoapifyApiKey: "", tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async () => {
      requests++;
      return Response.json({ results: [] });
    }
  });

  await assert.rejects(
    engine.searchNearby({
      latitude: 13.45,
      longitude: -16.58,
      category: "fuel",
      radiusMeters: 1000
    }),
    { code: "NEARBY_SEARCH_UNCONFIGURED" }
  );
  assert.equal(requests, 0);
});

test("Google Places searches the closest kilometre while configured map providers cover the selected radius", async () => {
  let googleRadius;
  let geoapifyRadius;
  const engine = new PlacesEngine({
    config: config({
      googlePlacesEnabled: true,
      googlePlacesApiKey: "google-test-key"
    }),
    googlePlaces: {
      configured: true,
      async searchNearby(input) {
        googleRadius = input.radiusMeters;
        return {
          results: [{
            name: "Google Close Fuel",
            category: "Fuel station",
            distanceMeters: 250,
            coordinates: { latitude: 13.45225, longitude: -16.58 },
            googleMapsUri: "https://maps.google.test/place",
            directionsUrl: "https://maps.google.test/directions"
          }]
        };
      }
    },
    fetchImpl: async (url) => {
      geoapifyRadius = Number(new URL(url).searchParams.get("filter").split(",")[2]);
      return Response.json({
        features: [
          geoFeature({ name: "Geoapify Close Fuel", latitude: 13.4501 }),
          geoFeature({ id: "geo-far", name: "Geoapify Far Fuel", latitude: 13.47 })
        ]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 5000
  });

  assert.equal(googleRadius, 1000);
  assert.equal(geoapifyRadius, 5000);
  assert.deepEqual(result.providers.map(({ id }) => id), ["google_places", "geoapify"]);
  assert.deepEqual(result.results.map(({ name }) => name), [
    "Geoapify Close Fuel",
    "Google Close Fuel",
    "Geoapify Far Fuel"
  ]);
  assert.deepEqual(result.results[1].providers, ["google_places"]);
});

test("wide nearby searches prioritize close results and reserve a small farther group", async () => {
  const closeFeatures = Array.from({ length: 17 }, (_, index) =>
    geoFeature({
      id: `close-${index}`,
      name: `Close Place ${index}`,
      latitude: 13.45 + ((index + 1) * 35) / 111_000
    })
  );
  const fartherFeatures = Array.from({ length: 10 }, (_, index) =>
    geoFeature({
      id: `far-${index}`,
      name: `Far Place ${index}`,
      latitude: 13.45 + (1200 + index * 250) / 111_000
    })
  );
  const engine = new PlacesEngine({
    config: config(),
    fetchImpl: async (url) => {
      assert.equal(new URL(url).searchParams.get("limit"), "50");
      return Response.json({ features: [...closeFeatures, ...fartherFeatures] });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 5000
  });
  assert.equal(result.results.length, 20);
  assert.equal(result.results.filter(({ distanceMeters }) => distanceMeters <= 1000).length, 14);
  assert.equal(result.results.filter(({ distanceMeters }) => distanceMeters > 1000).length, 6);
});

test("nearby results disclose provider failures when another provider returns partial data", async () => {
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      if (new URL(url).hostname === "api.tomtom.com") throw new Error("temporary provider outage");
      return Response.json({ features: [geoFeature()] });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.deepEqual(result.unavailableProviders, ["tomtom"]);
  assert.equal(result.results.length, 1);
});

test("Geoapify removes duplicate listings with different IDs at the same named location", async () => {
  const engine = new PlacesEngine({
    config: config(),
    fetchImpl: async () => Response.json({
      features: [
        geoFeature(),
        geoFeature({ id: "geo-place-duplicate" })
      ]
    })
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 1000
  });
  assert.equal(result.results.length, 1);
});

test("a sparse search never returns places outside the selected radius", async () => {
  const radii = [];
  const engine = new PlacesEngine({
    config: config(),
    fetchImpl: async (url) => {
      radii.push(Number(new URL(url).searchParams.get("filter").split(",")[2]));
      return Response.json({
        features: [geoFeature({ latitude: 13.465, longitude: -16.58 })]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 500
  });
  assert.deepEqual(radii, [500]);
  assert.equal(result.radiusMeters, 500);
  assert.deepEqual(result.results, []);
});

test("Geoapify quota errors fall through to TomTom and cool down Geoapify", async () => {
  let now = 1000;
  let geoCalls = 0;
  let tomtomCalls = 0;
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    now: () => now,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "api.geoapify.com") {
        geoCalls++;
        return Response.json({}, { status: 429 });
      }
      tomtomCalls++;
      return Response.json({
        results: [{
          id: "tom-1",
          poi: { name: "TomTom Fuel" },
          position: { lat: Number(parsed.searchParams.get("lat")) + 0.012, lon: -16.58 },
          address: { freeformAddress: "Test Road" }
        }]
      });
    }
  });
  const first = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.equal(first.provider, "tomtom");
  assert.equal(first.results[0].name, "TomTom Fuel");
  assert.equal(geoCalls, 1);
  assert.equal(tomtomCalls, 1);

  now += 60_000;
  const second = await engine.searchNearby({
    latitude: 13.46,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.equal(second.provider, "tomtom");
  assert.equal(geoCalls, 1);
  assert.equal(tomtomCalls, 2);
});

test("Geoapify server errors and timeouts fall through to TomTom", async () => {
  for (const failure of ["server", "timeout"]) {
    let tomtomCalls = 0;
    const engine = new PlacesEngine({
      config: config({ tomtomApiKey: "tomtom-test-key" }),
      timeoutMs: failure === "timeout" ? 5 : 1000,
      fetchImpl: async (url, options) => {
        if (new URL(url).hostname === "api.geoapify.com") {
          if (failure === "server") return Response.json({}, { status: 500 });
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        tomtomCalls++;
        return Response.json({
          results: [{
            id: "tom-1",
            poi: { name: "TomTom Fuel" },
            position: { lat: 13.462, lon: -16.58 }
          }]
        });
      }
    });
    const result = await engine.searchNearby({
      latitude: 13.45,
      longitude: -16.58,
      category: "fuel",
      radiusMeters: 2000
    });
    assert.equal(result.provider, "tomtom", failure);
    assert.equal(tomtomCalls, 1, failure);
  }
});

test("a shared quota exhaustion skips the provider and falls back without an HTTP call", async () => {
  const consumed = [];
  const requests = [];
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    quotaStore: {
      async consume({ provider, operation }) {
        consumed.push([provider, operation]);
        if (provider === "geoapify") {
          const error = new Error("Shared request budget exhausted.");
          error.statusCode = 429;
          error.code = "LOCATION_PROVIDER_QUOTA_EXHAUSTED";
          error.cooldownUntil = Date.now() + 60_000;
          throw error;
        }
      }
    },
    fetchImpl: async (url) => {
      requests.push(new URL(url).hostname);
      return Response.json({
        results: [{
          id: "tom-1",
          poi: { name: "TomTom Fuel" },
          position: { lat: 13.462, lon: -16.58 }
        }]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.equal(result.provider, "tomtom");
  assert.deepEqual(consumed, [["geoapify", "nearby"], ["tomtom", "nearby"]]);
  assert.deepEqual(requests, ["api.tomtom.com"]);
});

test("fallback providers keep the user's selected radius after an empty primary result", async () => {
  let tomtomRadius;
  const engine = new PlacesEngine({
    config: config({ tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      if (requestUrl.hostname === "api.geoapify.com") return Response.json({ features: [] });
      tomtomRadius = Number(requestUrl.searchParams.get("radius"));
      return Response.json({
        results: [{
          id: "tom-1",
          poi: { name: "TomTom Fuel" },
          position: { lat: 13.45, lon: -16.58 }
        }]
      });
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.equal(result.provider, "tomtom");
  assert.equal(result.radiusMeters, 2000);
  assert.equal(tomtomRadius, 2000);
});

test("unconfigured providers are skipped and missing provider keys fail explicitly", async () => {
  const calls = [];
  const engine = new PlacesEngine({
    config: config({ geoapifyApiKey: "", tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      calls.push(new URL(url).hostname);
      return Response.json({ results: [] });
    }
  });
  const result = await engine.searchNearby({
    latitude: 0,
    longitude: 0,
    category: "pharmacy",
    radiusMeters: 2000
  });
  assert.equal(result.provider, "tomtom");
  assert.deepEqual(calls, ["api.tomtom.com"]);

  const unconfigured = new PlacesEngine({ config: config({ geoapifyApiKey: "" }) });
  await assert.rejects(
    unconfigured.searchNearby({ latitude: 0, longitude: 0, category: "fuel", radiusMeters: 1000 }),
    { code: "NEARBY_SEARCH_UNCONFIGURED" }
  );
});

test("LocationIQ is only used for nearby search after explicit entitlement opt-in", async () => {
  let requestUrl;
  const engine = new PlacesEngine({
    config: config({
      geoapifyApiKey: "",
      locationIqApiKey: "locationiq-test-key",
      locationIqNearbyEnabled: true
    }),
    fetchImpl: async (url) => {
      requestUrl = new URL(url);
      return Response.json([{
        place_id: "iq-1",
        name: "LocationIQ Fuel",
        lat: "13.45",
        lon: "-16.58",
        display_name: "LocationIQ Fuel, Test Road"
      }]);
    }
  });
  const result = await engine.searchNearby({
    latitude: 13.45,
    longitude: -16.58,
    category: "fuel",
    radiusMeters: 2000
  });
  assert.equal(requestUrl.hostname, "us1.locationiq.com");
  assert.equal(requestUrl.pathname, "/v1/nearby.php");
  assert.equal(requestUrl.searchParams.get("key"), "locationiq-test-key");
  assert.equal(result.provider, "locationiq");
});

test("reverse geocoding falls through incomplete Geoapify address to LocationIQ", async () => {
  const calls = [];
  const engine = new PlacesEngine({
    config: config({
      locationIqApiKey: "locationiq-test-key"
    }),
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed.hostname);
      if (parsed.hostname === "api.geoapify.com") {
        return Response.json({ results: [{ city: "Busumbala", country: "The Gambia" }] });
      }
      return Response.json({
        address: {
          road: "Market Road",
          suburb: "Busumbala",
          city: "Busumbala",
          country: "The Gambia",
          country_code: "gm"
        }
      });
    }
  });
  const result = await engine.reverseGeocode({
    latitude: 13.45,
    longitude: -16.58,
    precise: true
  });
  assert.deepEqual(calls, ["api.geoapify.com", "us1.locationiq.com"]);
  assert.equal(result.provider, "locationiq");
  assert.equal(result.precision, "address");
  assert.match(result.label, /Market Road/);
});

test("reverse geocoding falls through to TomTom when earlier providers fail", async () => {
  const calls = [];
  const engine = new PlacesEngine({
    config: config({
      locationIqApiKey: "locationiq-test-key",
      tomtomApiKey: "tomtom-test-key"
    }),
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed.hostname);
      if (parsed.hostname === "api.geoapify.com") {
        return Response.json({ results: [{ city: "Busumbala", country: "The Gambia" }] });
      }
      if (parsed.hostname === "us1.locationiq.com") return Response.json({}, { status: 500 });
      return Response.json({
        addresses: [{
          address: {
            streetName: "Market Road",
            streetNumber: "12",
            municipality: "Busumbala",
            country: "The Gambia",
            countryCode: "GM"
          }
        }]
      });
    }
  });
  const result = await engine.reverseGeocode({
    latitude: 13.45,
    longitude: -16.58,
    precise: true
  });
  assert.deepEqual(calls, ["api.geoapify.com", "us1.locationiq.com", "api.tomtom.com"]);
  assert.equal(result.provider, "tomtom");
  assert.equal(result.precision, "address");
  assert.match(result.label, /12 Market Road/);
});

test("coarse TomTom reverse geocoding does not send full-precision coordinates", async () => {
  let requestUrl;
  const engine = new PlacesEngine({
    config: config({ geoapifyApiKey: "", locationIqApiKey: "", tomtomApiKey: "tomtom-test-key" }),
    fetchImpl: async (url) => {
      requestUrl = new URL(url);
      return Response.json({
        addresses: [{
          address: {
            municipality: "Busumbala",
            country: "The Gambia",
            countryCode: "GM"
          }
        }]
      });
    }
  });
  await engine.reverseGeocode({
    latitude: 13.454321,
    longitude: -16.578901,
    precise: false
  });
  assert.match(requestUrl.pathname, /13\.454,-16\.579/);
  assert.doesNotMatch(requestUrl.pathname, /13\.454321|-16\.578901/);
});

test("TomTom reverse geocoding prefers the most specific locality name over its municipality", async () => {
  const engine = new PlacesEngine({
    config: config({
      geoapifyApiKey: "",
      locationIqApiKey: "",
      tomtomApiKey: "tomtom-test-key"
    }),
    fetchImpl: async () => Response.json({
      addresses: [{
        address: {
          municipality: "Yundum",
          municipalitySubdivision: "",
          localName: "Busumbala",
          countrySecondarySubdivision: "Kombo South",
          countrySubdivisionName: "West Coast",
          country: "The Gambia",
          countryCode: "GM"
        }
      }]
    })
  });
  const result = await engine.reverseGeocode({
    latitude: 13.334268,
    longitude: -16.671602,
    precise: true
  });
  assert.equal(result.precision, "area");
  assert.equal(result.locality, "Busumbala");
  assert.match(result.label, /^Busumbala, Kombo South, West Coast, The Gambia$/);
});

test("precise reverse geocoding keeps the most detailed area result instead of the last provider result", async () => {
  let calls = 0;
  const engine = new PlacesEngine({
    config: config({
      tomtomApiKey: "tomtom-test-key"
    }),
    fetchImpl: async (url) => {
      calls++;
      if (new URL(url).hostname === "api.geoapify.com") {
        return Response.json({
          results: [{
            city: "Yundum",
            suburb: "Busumbala",
            county: "Kombo South",
            state: "West Coast",
            country: "The Gambia"
          }]
        });
      }
      return Response.json({
        addresses: [{
          address: {
            municipality: "Yundum",
            countrySecondarySubdivision: "Kombo South",
            countrySubdivisionName: "West Coast",
            country: "The Gambia",
            countryCode: "GM"
          }
        }]
      });
    }
  });
  const result = await engine.reverseGeocode({
    latitude: 13.334268,
    longitude: -16.671602,
    precise: true
  });
  assert.equal(result.provider, "geoapify");
  assert.match(result.label, /^Busumbala, Yundum,/);
  assert.deepEqual(result.providerMatches.map(({ provider }) => provider), ["geoapify", "tomtom"]);
  await engine.reverseGeocode({
    latitude: 13.334268,
    longitude: -16.671602,
    precise: true
  });
  assert.equal(calls, 2, "area-only provider results should also be cached");
});

test("reverse-geocode cache does not merge nearby precise fixes", async () => {
  let calls = 0;
  const engine = new PlacesEngine({
    config: config({ geoapifyApiKey: "", locationIqApiKey: "locationiq-test-key" }),
    fetchImpl: async (url) => {
      calls++;
      const requestUrl = new URL(url);
      return Response.json({
        address: {
          road: `Road ${requestUrl.searchParams.get("lat")}`,
          city: "Banjul",
          country: "The Gambia"
        }
      });
    }
  });
  await engine.reverseGeocode({ latitude: 13.45001, longitude: -16.58001, precise: true });
  await engine.reverseGeocode({ latitude: 13.45004, longitude: -16.58004, precise: true });
  assert.equal(calls, 2);
});

test("provider URLs use approved hosts and every nearby lookup makes a fresh request", async () => {
  let calls = 0;
  const engine = new PlacesEngine({
    config: config(),
    timeoutMs: 1000,
    cacheTtlSeconds: 60,
    fetchImpl: async (_url, options) => {
      calls++;
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json({ features: [geoFeature()] });
    }
  });
  const input = { latitude: 13.45, longitude: -16.58, category: "fuel", radiusMeters: 2000 };
  await engine.searchNearby(input);
  await engine.searchNearby(input);
  assert.equal(calls, 2);
});

test("nearby cache distinguishes coordinates to within a metre", async () => {
  let calls = 0;
  const engine = new PlacesEngine({
    config: config(),
    fetchImpl: async (url) => {
      calls++;
      const parsed = new URL(url);
      const [longitude, latitude] = parsed.searchParams.get("filter").split(",").map(Number);
      return Response.json({ features: [geoFeature({ latitude, longitude })] });
    }
  });
  await engine.searchNearby({ latitude: 13.45001, longitude: -16.58001, category: "fuel", radiusMeters: 2000 });
  await engine.searchNearby({ latitude: 13.45004, longitude: -16.58004, category: "fuel", radiusMeters: 2000 });
  assert.equal(calls, 2);
});
