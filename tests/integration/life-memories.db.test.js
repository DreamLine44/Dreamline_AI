import { withMongoDatabase } from "../helpers/setupEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_life_memory_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("life memories against a real MongoDB", { skip }, () => {
  let mongoose;
  let LifeMemory;
  let store;
  let userId;
  let otherUserId;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ LifeMemory } = await import("../../src/database/models/LifeMemory.js"));
    ({ mongoLifeMemoryStore: store } = await import("../../src/life/lifeMemory.store.js"));
    await LifeMemory.syncIndexes();
    userId = new mongoose.Types.ObjectId();
    otherUserId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    if (userId && LifeMemory) {
      await LifeMemory.deleteMany({ userId: { $in: [userId, otherUserId] } });
    }
    await mongoose?.disconnect();
  });

  it("persists private memories, orders them for retrieval, and prevents cross-account access", async () => {
    const dream = await store.create({
      userId,
      title: "Community learning space",
      content: "I hope to open a community learning space.",
      category: "dream",
      occurredAt: new Date("2026-03-15T00:00:00.000Z"),
      tags: ["community"]
    });
    const privateMemory = await store.create({
      userId: otherUserId,
      title: "Private memory",
      content: "This must never appear in another user's results.",
      category: "experience"
    });

    assert.deepEqual((await store.listForContext({ userId })).map(({ title }) => title), ["Community learning space"]);
    assert.deepEqual((await store.list({ userId, limit: 10 })).map(({ title }) => title), ["Community learning space"]);
    assert.equal(await store.update({
      userId,
      memoryId: privateMemory._id,
      changes: { content: "Changed by another user" }
    }), null);
    assert.equal(await store.delete({ userId, memoryId: privateMemory._id }), false);
    assert.equal(await store.delete({ userId, memoryId: dream._id }), true);
  });
});
