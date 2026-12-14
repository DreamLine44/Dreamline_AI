import assert from "node:assert/strict";
import test from "node:test";
import { MongoLocationProviderQuota } from "../../src/location/MongoLocationProviderQuota.js";

function createFakeConnection() {
  const documents = new Map();
  let indexCreations = 0;
  const collection = {
    async createIndex() {
      indexCreations++;
      return "location_provider_quota_ttl";
    },
    async updateOne(filter, update, options = {}) {
      let document = documents.get(filter._id);
      if (!document && options.upsert) {
        document = { _id: filter._id, ...update.$setOnInsert };
        documents.set(filter._id, document);
        return { matchedCount: 0, upsertedCount: 1 };
      }
      if (
        !document ||
        (filter.used && document.used >= filter.used.$lt) ||
        (filter.nextAllowedAt && document.nextAllowedAt > filter.nextAllowedAt.$lte)
      ) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      if (update.$set) Object.assign(document, update.$set);
      if (update.$inc?.used) document.used += update.$inc.used;
      return { matchedCount: 1, modifiedCount: 1 };
    }
  };
  return {
    connection: {
      db: { collection: () => collection }
    },
    documents,
    get indexCreations() {
      return indexCreations;
    }
  };
}

test("Mongo provider quotas cap requests shared by independent app instances", async () => {
  const fake = createFakeConnection();
  let currentTime = new Date("2026-12-12T12:00:00.000Z");
  const quota = new MongoLocationProviderQuota({
    connection: fake.connection,
    config: { geoapifyDailyRequestLimit: 3 },
    minProviderIntervalMs: 0,
    now: () => currentTime
  });
  const replicaQuota = new MongoLocationProviderQuota({
    connection: fake.connection,
    config: { geoapifyDailyRequestLimit: 3 },
    minProviderIntervalMs: 0,
    now: () => currentTime
  });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) =>
    (index % 2 ? replicaQuota : quota).consume({ provider: "geoapify", operation: "nearby" })
  ));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 3);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.code, "LOCATION_PROVIDER_QUOTA_EXHAUSTED");
  assert.equal(rejected.reason.cooldownUntil, Date.parse("2026-12-13T00:00:00.000Z"));
  assert.equal([...fake.documents.values()].find((document) => document.group === "all").used, 3);
  await assert.rejects(
    quota.consume({ provider: "geoapify", operation: "reverse" }),
    { code: "LOCATION_PROVIDER_QUOTA_EXHAUSTED" }
  );

  currentTime = new Date("2026-12-13T00:00:01.000Z");
  await quota.consume({ provider: "geoapify", operation: "reverse" });
  assert.equal(fake.documents.size, 3);
  assert.equal(fake.indexCreations, 2);
});

test("TomTom nearby and reverse quotas use separate monthly budgets", async () => {
  const fake = createFakeConnection();
  const quota = new MongoLocationProviderQuota({
    connection: fake.connection,
    config: {
      tomtomNearbyMonthlyRequestLimit: 1,
      tomtomReverseMonthlyRequestLimit: 1
    },
    minProviderIntervalMs: 0,
    now: () => new Date("2026-12-12T12:00:00.000Z")
  });

  await quota.consume({ provider: "tomtom", operation: "nearby" });
  await quota.consume({ provider: "tomtom", operation: "reverse" });
  await assert.rejects(
    quota.consume({ provider: "tomtom", operation: "nearby" }),
    { code: "LOCATION_PROVIDER_QUOTA_EXHAUSTED" }
  );
  assert.deepEqual(
    [...fake.documents.values()]
      .filter((document) => document.group)
      .map(({ group, used }) => [group, used])
      .sort(),
    [["nearby", 1], ["reverse", 1]]
  );
});

test("OpenStreetMap fallback has a shared daily request cap", async () => {
  const fake = createFakeConnection();
  const quota = new MongoLocationProviderQuota({
    connection: fake.connection,
    config: { nominatimDailyRequestLimit: 1 },
    minProviderIntervalMs: 0,
    now: () => new Date("2026-12-12T12:00:00.000Z")
  });

  await quota.consume({ provider: "openstreetmap", operation: "reverse" });
  await assert.rejects(
    quota.consume({ provider: "openstreetmap", operation: "reverse" }),
    { code: "LOCATION_PROVIDER_QUOTA_EXHAUSTED" }
  );
});

test("shared provider request pacing is enforced across independent app instances", async () => {
  const fake = createFakeConnection();
  let currentTime = new Date("2026-12-12T12:00:00.000Z");
  const config = { geoapifyDailyRequestLimit: 10 };
  const firstReplica = new MongoLocationProviderQuota({
    connection: fake.connection,
    config,
    now: () => currentTime
  });
  const secondReplica = new MongoLocationProviderQuota({
    connection: fake.connection,
    config,
    now: () => currentTime
  });

  await firstReplica.consume({ provider: "geoapify", operation: "nearby" });
  await assert.rejects(
    secondReplica.consume({ provider: "geoapify", operation: "reverse" }),
    { code: "LOCATION_PROVIDER_RATE_LIMITED" }
  );
  currentTime = new Date(currentTime.getTime() + 1001);
  await secondReplica.consume({ provider: "geoapify", operation: "reverse" });
});

test("per-user hourly location limits are shared across independent app instances", async () => {
  const fake = createFakeConnection();
  let currentTime = new Date("2026-12-12T12:30:00.000Z");
  const firstReplica = new MongoLocationProviderQuota({
    connection: fake.connection,
    now: () => currentTime
  });
  const secondReplica = new MongoLocationProviderQuota({
    connection: fake.connection,
    now: () => currentTime
  });

  await Promise.all([
    firstReplica.consumeUserHourly({ userId: "user-1", provider: "tomtom", limit: 2 }),
    secondReplica.consumeUserHourly({ userId: "user-1", provider: "tomtom", limit: 2 })
  ]);
  await assert.rejects(
    firstReplica.consumeUserHourly({ userId: "user-1", provider: "tomtom", limit: 2 }),
    { code: "LOCATION_USER_RATE_LIMITED", cooldownUntil: Date.parse("2026-12-12T13:00:00.000Z") }
  );
  await secondReplica.consumeUserHourly({ userId: "user-2", provider: "tomtom", limit: 2 });
  currentTime = new Date("2026-12-12T13:00:00.000Z");
  await firstReplica.consumeUserHourly({ userId: "user-1", provider: "tomtom", limit: 2 });
});

test("provider calls fail closed when the shared quota database is unavailable", async () => {
  const quota = new MongoLocationProviderQuota({
    connection: { db: null },
    config: { geoapifyDailyRequestLimit: 10 }
  });
  await assert.rejects(
    quota.consume({ provider: "geoapify", operation: "nearby" }),
    { code: "LOCATION_QUOTA_STORE_UNAVAILABLE" }
  );
});
