// Runs the usage-store contract against a real MongoDB, plus retention (TTL) management.
// Skipped (and reported as skipped) unless MONGODB_TEST_URI is set; the database name must
// contain "test" because the aiusages collection is wiped.
import { withMongoDatabase } from "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { runUsageStoreContract } from "../helpers/usageStoreContract.js";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_usage_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("AI usage store against a real MongoDB", { skip }, () => {
  let mongoose, AIUsage, MongoUsageStore;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ AIUsage } = await import("../../src/database/models/AIUsage.js"));
    ({ MongoUsageStore } = await import("../../src/ai/usage/stores.js"));
    await AIUsage.deleteMany({});
    await AIUsage.syncIndexes();
  });
  after(async () => {
    await AIUsage?.deleteMany({});
    await mongoose?.disconnect();
  });

  runUsageStoreContract(it, {
    createStore: () => new MongoUsageStore(),
    newUserId: () => new mongoose.Types.ObjectId().toString(),
    reset: () => AIUsage.deleteMany({})
  });

  it("rejects entries that violate the schema (e.g. an unknown status)", async () => {
    await assert.rejects(new MongoUsageStore().insert({ status: "maybe", providerId: "groq" }), /status/);
    await assert.rejects(new MongoUsageStore().insert({ providerId: "groq" }), /status/);
  });

  it("stores a system request without a user and keeps it out of any user's totals", async () => {
    await AIUsage.deleteMany({});
    const store = new MongoUsageStore();
    await store.insert({ status: "success", providerId: "groq", model: "m", totalTokens: 10, usageSource: "estimated" });
    const doc = await AIUsage.findOne({});
    assert.equal(doc.userId, null);
    assert.equal((await store.totals(new mongoose.Types.ObjectId().toString(), new Date(0))).requests, 0);
  });

  it("retention: creates, updates, is idempotent for, and removes the TTL index", async () => {
    const store = new MongoUsageStore();
    const ttl = async () => (await AIUsage.collection.indexes()).find((i) => i.name === "usage_ttl");
    await store.syncRetention(0);
    assert.equal(await ttl(), undefined);
    await store.syncRetention(30);
    assert.equal((await ttl()).expireAfterSeconds, 30 * 86400);
    await store.syncRetention(30);
    assert.equal((await ttl()).expireAfterSeconds, 30 * 86400, "idempotent");
    await store.syncRetention(7);
    assert.equal((await ttl()).expireAfterSeconds, 7 * 86400, "changing the setting updates the existing index");
    await store.syncRetention(0);
    assert.equal(await ttl(), undefined, "zero means keep forever");
  });

  it("the query indexes exist", async () => {
    const names = (await AIUsage.collection.indexes()).map((i) => Object.keys(i.key).join(","));
    assert.ok(names.includes("userId,createdAt"));
    assert.ok(names.includes("providerId,model,createdAt"));
  });
});
