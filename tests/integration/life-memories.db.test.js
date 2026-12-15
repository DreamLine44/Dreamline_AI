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
    const undatedNote = await store.create({
      userId,
      title: "Today's journal note",
      content: "I wrote a journal note today.",
      category: "activity"
    });

    assert.deepEqual(
      new Set((await store.listForContext({ userId })).memories.map(({ title }) => title)),
      new Set(["Community learning space", "Today's journal note"])
    );
    const marchJournal = await store.listForContext({
      userId,
      query: "What did I spend in March 2026?",
      timeZone: "Africa/Banjul"
    });
    assert.equal(marchJournal.matchingPeriodCount, 1);
    assert.deepEqual(
      new Set(marchJournal.memories.map(({ title }) => title)),
      new Set(["Community learning space", "Today's journal note"])
    );
    const todayJournal = await store.listForContext({
      userId,
      query: "What did I do today?",
      timeZone: "Africa/Banjul"
    });
    assert.equal(todayJournal.matchingPeriodCount, 1);
    assert.ok(todayJournal.memories.some(({ title }) => title === "Today's journal note"));
    assert.deepEqual(
      new Set((await store.list({ userId, limit: 10 })).map(({ title }) => title)),
      new Set(["Community learning space", "Today's journal note"])
    );
    assert.equal(await store.update({
      userId,
      memoryId: privateMemory._id,
      changes: { content: "Changed by another user" }
    }), null);
    assert.equal(await store.delete({ userId, memoryId: privateMemory._id }), false);
    assert.equal(await store.delete({ userId, memoryId: dream._id }), true);
    assert.equal(await store.delete({ userId, memoryId: undatedNote._id }), true);
  });
});
