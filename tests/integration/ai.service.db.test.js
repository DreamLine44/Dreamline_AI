// The full AI service (real adapters over HTTP to fake providers) persisting usage to a real MongoDB,
// and enforcing limits from real aggregates. Skipped unless MONGODB_TEST_URI is set; the database
// name must contain "test" because the aiusages collection is wiped.
import { withMongoDatabase } from "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { fail, hello, makeWorld } from "../helpers/aiWorld.js";
import { rejection } from "../helpers/fakeProviderServer.js";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_ai_service_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("AI service with MongoDB usage storage", { skip }, () => {
  let mongoose, AIUsage, MongoUsageStore, userId;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ AIUsage } = await import("../../src/database/models/AIUsage.js"));
    ({ MongoUsageStore } = await import("../../src/ai/usage/stores.js"));
  });
  beforeEach(async () => {
    await AIUsage.deleteMany({});
    userId = new mongoose.Types.ObjectId().toString();
  });
  after(async () => {
    await AIUsage?.deleteMany({});
    await mongoose?.disconnect();
  });

  it("persists a successful request with provenance, and a fail-over with its full attempt history", async () => {
    const world = await makeWorld({ usageStore: new MongoUsageStore() });
    try {
      await world.service.generate(hello({ userId, requestId: "r-ok" }));
      world.b.groq.chat = fail(500, "down");
      await world.service.generate(hello({ userId, requestId: "r-fallback" }));

      const docs = await AIUsage.find({ userId }).sort({ createdAt: 1 }).lean();
      assert.equal(docs.length, 2);
      const [a, b] = docs;
      assert.deepEqual({ p: a.providerId, st: a.status, src: a.usageSource, tok: a.totalTokens, fb: a.fallbackUsed, cost: a.estimatedCostUsd, cs: a.costSource }, { p: "groq", st: "success", src: "provider", tok: 15, fb: false, cost: null, cs: "unknown" });
      assert.equal(b.fallbackUsed, true);
      assert.equal(b.attemptCount, 3);
      assert.deepEqual(b.attempts.map((x) => [x.providerId, x.outcome, x.errorKind ?? null]), [["groq", "failed", "server_error"], ["groq", "failed", "server_error"], ["openrouter", "success", null]]);
      assert.equal(b.requestId, "r-fallback");
      assert.equal(a.actualCostUsd, null, "no provider reports real spend yet, so nothing is claimed");
      assert.ok(!JSON.stringify(docs).includes("hi there"), "prompt text is never stored in usage records");
    } finally {
      await world.close();
    }
  });

  it("records failures too, so spend and reliability reporting is complete", async () => {
    const world = await makeWorld({ usageStore: new MongoUsageStore() });
    try {
      world.b.groq.chat = fail(500);
      world.b.openrouter.chat = fail(503);
      await rejection(world.service.generate(hello({ userId })));
      const doc = await AIUsage.findOne({ userId }).lean();
      assert.deepEqual({ st: doc.status, k: doc.errorKind, n: doc.attemptCount, tok: doc.totalTokens }, { st: "failed", k: "server_error", n: 4, tok: null });
    } finally {
      await world.close();
    }
  });

  it("enforces a limit from stored usage, per user, and summaries agree with what happened", async () => {
    const world = await makeWorld({ usageStore: new MongoUsageStore(), env: { AI_USER_DAILY_TOKEN_LIMIT: "50" } });
    try {
      const other = new mongoose.Types.ObjectId().toString();
      for (let i = 0; i < 3; i += 1) assert.deepEqual((await world.service.generate(hello({ userId }))).warnings, [], `request ${i + 1}: under 80% of the limit`);
      const near = await world.service.generate(hello({ userId }));
      assert.equal(near.warnings[0]?.type, "usage_limit_approaching", "45 of 50 tokens were used before this request");
      const err = await rejection(world.service.generate(hello({ userId })));
      assert.deepEqual({ c: err.code, used: err.details.used }, { c: "USAGE_LIMIT_EXCEEDED", used: 60 });
      assert.equal((await world.service.generate(hello({ userId: other }))).text.length > 0, true);

      const rows = await world.runtime.usage.summary({ userId });
      assert.equal(rows.length, 1);
      assert.deepEqual({ p: rows[0].providerId, req: rows[0].requests, ok: rows[0].successes, tok: rows[0].totalTokens, unk: rows[0].unknownCostRequests }, { p: "groq", req: 4, ok: 4, tok: 60, unk: 4 });
    } finally {
      await world.close();
    }
  });
});
