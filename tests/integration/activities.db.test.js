import { withMongoDatabase } from "../helpers/setupEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_activities_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("activities against a real MongoDB", { skip }, () => {
  let mongoose;
  let Activity;
  let activityStore;
  let userId;
  let otherUserId;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ Activity } = await import("../../src/database/models/Activity.js"));
    ({ mongoActivityStore: activityStore } = await import("../../src/activities/activity.store.js"));
    await Activity.syncIndexes();
    userId = new mongoose.Types.ObjectId();
    otherUserId = new mongoose.Types.ObjectId();
  });

  after(async () => {
    if (userId && Activity) {
      await Activity.deleteMany({ userId: { $in: [userId, otherUserId] } });
    }
    await mongoose?.disconnect();
  });

  it("persists owned activities, filters active context, and prevents cross-account access", async () => {
    const planned = await activityStore.create({
      userId,
      title: "Build a portfolio",
      notes: "Start with one project"
    });
    const other = await activityStore.create({ userId: otherUserId, title: "Private plan" });
    assert.equal(planned.status, "planned");

    await activityStore.update({ userId, activityId: planned._id, changes: { status: "in_progress" } });
    await activityStore.update({ userId, activityId: other._id, changes: { status: "completed" } });

    assert.deepEqual((await activityStore.listActive({ userId })).map((row) => row.title), ["Build a portfolio"]);
    assert.deepEqual((await activityStore.list({ userId })).map((row) => row.title), ["Build a portfolio"]);
    assert.equal(await activityStore.update({
      userId,
      activityId: other._id,
      changes: { status: "completed" }
    }), null);
    assert.equal(await activityStore.delete({ userId, activityId: other._id }), false);
    assert.equal(await activityStore.delete({ userId, activityId: planned._id }), true);
  });
});
