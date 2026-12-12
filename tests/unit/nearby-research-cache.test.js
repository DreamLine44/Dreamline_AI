import assert from "node:assert/strict";
import test from "node:test";
import { NearbyResearchCache } from "../../src/location/NearbyResearchCache.js";

const location = (overrides = {}) => ({
  latitude: 13.45,
  longitude: -16.58,
  accuracy: 10,
  timestamp: new Date().toISOString(),
  ...overrides
});
const result = (overrides = {}) => ({
  category: "Nearby places",
  radiusMeters: 2000,
  results: [{ name: "Market" }],
  ...overrides
});

test("nearby research is reused only for the same user, nearby current fix, generic places, and covered radius", () => {
  const cache = new NearbyResearchCache();
  const snapshot = result();
  cache.store({ userId: "user-1", location: location(), result: snapshot });

  assert.equal(cache.get({
    userId: "user-1",
    location: location({ latitude: 13.4501 }),
    category: "places",
    radiusMeters: 2000
  }), snapshot);
  assert.equal(cache.get({ userId: "user-2", location: location(), category: "places", radiusMeters: 2000 }), null);
  assert.equal(cache.get({ userId: "user-1", location: location(), category: "pharmacy", radiusMeters: 2000 }), null);
  assert.equal(cache.get({ userId: "user-1", location: location(), category: "places", radiusMeters: 5000 }), null);
  assert.equal(cache.get({
    userId: "user-1",
    location: location({ latitude: 13.46 }),
    category: "places",
    radiusMeters: 2000
  }), null);
});

test("nearby research expires, is bounded, and can be explicitly cleared", () => {
  let now = 1000;
  const cache = new NearbyResearchCache({ ttlMs: 100, maxEntries: 1, now: () => now });
  const firstLocation = location();
  const request = (userId) => cache.store({ userId, location: firstLocation, result: result() });
  const lookup = (userId) => cache.get({ userId, location: firstLocation, category: "places", radiusMeters: 1000 });

  request("user-1");
  assert.equal(lookup("user-1")?.category, "Nearby places");
  request("user-2");
  assert.equal(lookup("user-1"), null, "oldest user entry is evicted at capacity");
  assert.equal(cache.clear("user-2"), true);
  assert.equal(lookup("user-2"), null);

  request("user-1");
  now += 101;
  assert.equal(lookup("user-1"), null);
});
