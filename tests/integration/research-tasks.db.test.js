import { withMongoDatabase } from "../helpers/setupEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_research_tasks_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("research task archive against a real MongoDB", { skip }, () => {
  let mongoose;
  let ResearchTask;
  let researchTaskStore;
  let userId;
  let otherUserId;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ ResearchTask } = await import("../../src/database/models/ResearchTask.js"));
    ({ mongoResearchTaskStore: researchTaskStore } = await import("../../src/research/researchTask.store.js"));
    await ResearchTask.syncIndexes();
    userId = new mongoose.Types.ObjectId();
    otherUserId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    if (userId && ResearchTask) {
      await ResearchTask.deleteMany({ userId: { $in: [userId, otherUserId] } });
    }
    await mongoose?.disconnect();
  });

  it("returns bounded, owner-scoped summaries in stable cursor pages", async () => {
    const first = await researchTaskStore.create({
      userId,
      idempotencyKey: "research-task-owner-01",
      input: "First research",
      model: "mini"
    });
    const second = await researchTaskStore.create({
      userId,
      idempotencyKey: "research-task-owner-02",
      input: "Second research",
      model: "mini"
    });
    await researchTaskStore.create({
      userId: otherUserId,
      idempotencyKey: "research-task-other-01",
      input: "Other user's research",
      model: "mini"
    });
    await ResearchTask.updateOne(
      { _id: first._id },
      { $set: { status: "completed", report: "Private report", sources: [{ title: "Source", url: "https://example.com" }] } }
    );

    const pageOne = await researchTaskStore.listRecent({ userId, limit: 1 });
    assert.equal(pageOne.length, 1);
    assert.equal(pageOne[0]._id.toString(), second._id.toString());
    assert.equal(pageOne[0].input, "Second research");
    assert.equal(Object.hasOwn(pageOne[0], "report"), false);
    assert.equal(Object.hasOwn(pageOne[0], "sources"), false);

    const pageTwo = await researchTaskStore.listRecent({
      userId,
      limit: 2,
      before: pageOne[0]._id.toString()
    });
    assert.deepEqual(pageTwo.map((task) => task._id.toString()), [first._id.toString()]);
    assert.equal(pageTwo[0].status, "completed");
  });
});
