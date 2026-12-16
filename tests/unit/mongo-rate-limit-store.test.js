import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MongoRateLimitStore } from "../../src/core/middleware/rateLimit.js";

class FakeCollection {
  records = new Map();

  async createIndex() {}

  async findOneAndUpdate({ _id }, pipeline) {
    const now = new Date();
    const current = this.records.get(_id);
    const expired = !current || current.expiresAt <= now;
    const values = pipeline[0].$set;
    const hits = expired ? 1 : current.hits + 1;
    const expiresAt = expired ? values.expiresAt.$cond[1] : current.expiresAt;
    const updated = { _id, hits, expiresAt };
    this.records.set(_id, updated);
    return updated;
  }

  async updateOne({ _id, expiresAt, hits }, update) {
    const current = this.records.get(_id);
    if (!current || (expiresAt && current.expiresAt <= expiresAt.$gt) || (hits && current.hits <= hits.$gt)) {
      return { matchedCount: 0 };
    }
    current.hits += update.$inc.hits;
    return { matchedCount: 1 };
  }

  async deleteOne({ _id }) {
    return { deletedCount: Number(this.records.delete(_id)) };
  }
}

function createStore(namespace, database) {
  const store = new MongoRateLimitStore({ connection: { db: database }, namespace });
  store.init({ windowMs: 60_000 });
  return store;
}

test("Mongo rate limits share counters across instances and isolate policies", async () => {
  const collection = new FakeCollection();
  const database = { collection: () => collection };
  const first = createStore("login", database);
  const second = createStore("login", database);
  const separatePolicy = createStore("registration", database);

  assert.equal((await first.increment("client")).totalHits, 1);
  assert.equal((await second.increment("client")).totalHits, 2);
  assert.equal((await separatePolicy.increment("client")).totalHits, 1);

  await second.decrement("client");
  assert.equal((await first.increment("client")).totalHits, 2);
  await first.resetKey("client");
  assert.equal((await second.increment("client")).totalHits, 1);
});

test("Mongo rate-limit counters reset after their window expires", async () => {
  const collection = new FakeCollection();
  const first = createStore("expiring-policy", { collection: () => collection });
  const second = createStore("expiring-policy", { collection: () => collection });
  first.init({ windowMs: 1 });
  second.init({ windowMs: 1 });

  assert.equal((await first.increment("client")).totalHits, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await second.increment("client")).totalHits, 1);
});

test("Mongo rate-limit keys are stored as hashes, not raw user identifiers", async () => {
  const collection = new FakeCollection();
  const store = createStore("private-policy", { collection: () => collection });
  await store.increment("email@example.test");
  const [storedId] = collection.records.keys();
  assert.match(storedId, /^[a-f\d]{64}$/);
  assert.equal(storedId, createHash("sha256").update("private-policy:email@example.test").digest("hex"));
});
