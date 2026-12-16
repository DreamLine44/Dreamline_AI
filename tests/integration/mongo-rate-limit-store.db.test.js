import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { withMongoDatabase } from "../helpers/setupEnv.js";
import { MongoRateLimitStore } from "../../src/core/middleware/rateLimit.js";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_rate_limit_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

test("Mongo rate-limit counters are shared, isolated, atomic and windowed", { skip }, async (t) => {
  const connection = mongoose.createConnection();
  const namespace = `integration-${new mongoose.Types.ObjectId()}`;
  t.after(async () => {
    if (connection.db) {
      const ids = [namespace, `${namespace}-other`]
        .map((prefix) => createHash("sha256").update(`${prefix}:same-user`).digest("hex"));
      await connection.db.collection("http_rate_limits").deleteMany({ _id: { $in: ids } });
    }
    await connection.close();
  });
  connection.openUri(uri, { serverSelectionTimeoutMS: 5000 });
  await connection.asPromise();
  const collection = connection.db.collection("http_rate_limits");
  const first = new MongoRateLimitStore({ connection, namespace });
  const second = new MongoRateLimitStore({ connection, namespace });
  const isolated = new MongoRateLimitStore({ connection, namespace: `${namespace}-other` });
  first.init({ windowMs: 60_000 });
  second.init({ windowMs: 60_000 });
  isolated.init({ windowMs: 60_000 });

  const concurrent = await Promise.all(Array.from({ length: 10 }, () => first.increment("same-user")));
  assert.deepEqual(concurrent.map((item) => item.totalHits).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal((await second.increment("same-user")).totalHits, 11);
  assert.equal((await isolated.increment("same-user")).totalHits, 1);

  await second.decrement("same-user");
  assert.equal((await first.increment("same-user")).totalHits, 11);
  const ids = await collection.find({}).project({ _id: 1 }).toArray();
  assert.ok(ids.every(({ _id }) => typeof _id === "string" && /^[a-f\d]{64}$/.test(_id)));
  await first.resetKey("same-user");
  assert.equal((await second.increment("same-user")).totalHits, 1);
});
