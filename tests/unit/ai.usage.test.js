import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryUsageStore } from "../../src/ai/usage/stores.js";
import { UsageService } from "../../src/ai/usage/UsageService.js";
import { rejection } from "../helpers/fakeProviderServer.js";
import { runUsageStoreContract } from "../helpers/usageStoreContract.js";

let n = 0;
runUsageStoreContract(test, { createStore: () => new MemoryUsageStore(), newUserId: () => `user-${++n}` });

/* ------------------------------ limits -------------------------------- */

const NOW = new Date("2026-03-31T15:00:00Z");
const entry = (userId, over = {}) => ({ userId, providerId: "groq", model: "m", status: "success", totalTokens: 100, estimatedCostUsd: null, usageSource: "provider", createdAt: new Date("2026-03-31T09:00:00Z"), ...over });
const service = (limits, store = new MemoryUsageStore(), extra = {}) => ({ store, svc: new UsageService({ store, limits, now: () => NOW, ...extra }) });

test("no limits configured: nothing is checked and the store is never queried", async () => {
  const store = { totals: async () => { throw new Error("must not be called"); } };
  const out = await new UsageService({ store, limits: {} }).checkLimits("u1");
  assert.deepEqual(out, { warnings: [], usage: null });
  assert.deepEqual(await new UsageService({ store, limits: { dailyTokens: 10 } }).checkLimits(undefined), { warnings: [], usage: null }, "system calls without a user are not limited");
});

test("a usage totals database outage does not block AI requests", async () => {
  const logs = [];
  const svc = new UsageService({
    store: { totals: async () => { throw new Error("db down"); } },
    limits: { dailyTokens: 100 },
    logger: { warn: (message, metadata) => logs.push([message, metadata]), error() {} }
  });
  assert.deepEqual(await svc.checkLimits("u1"), { warnings: [], usage: null });
  assert.equal(logs[0][0], "ai_usage_limit_check_failed");
  assert.equal(logs[0][1].userId, "u1");
  assert.ok(!JSON.stringify(logs).includes("prompt"));
});

test("a daily token limit blocks at the limit with a precise 429 and the next UTC midnight as reset time", async () => {
  const { store, svc } = service({ dailyTokens: 300 });
  await store.insert(entry("u1", { totalTokens: 200 }));
  assert.deepEqual((await svc.checkLimits("u1")).warnings, [], "66% used: no warning yet");
  await store.insert(entry("u1", { totalTokens: 100 }));
  const err = await rejection(svc.checkLimits("u1"));
  assert.equal(err.statusCode, 429);
  assert.equal(err.code, "USAGE_LIMIT_EXCEEDED");
  assert.deepEqual(err.details, { limit: "daily_tokens", used: 300, max: 300, unit: "tokens", resetsAt: "2026-04-01T00:00:00.000Z" });
});

test("a warning appears at 80% of a limit, before it is exceeded", async () => {
  const { store, svc } = service({ dailyTokens: 1000 });
  await store.insert(entry("u1", { totalTokens: 850 }));
  const { warnings, usage } = await svc.checkLimits("u1");
  assert.equal(warnings.length, 1);
  assert.deepEqual({ t: warnings[0].type, l: warnings[0].limit, used: warnings[0].used }, { t: "usage_limit_approaching", l: "daily_tokens", used: 850 });
  assert.equal(usage.dailyTokens, 850);
});

test("yesterday counts toward the month but not the day; users do not affect each other", async () => {
  const { store, svc } = service({ dailyTokens: 500, monthlyTokens: 1000 });
  await store.insert(entry("u1", { totalTokens: 600, createdAt: new Date("2026-03-30T12:00:00Z") }));
  await store.insert(entry("u2", { totalTokens: 5000 }));
  const ok = await svc.checkLimits("u1");
  assert.equal(ok.usage.dailyTokens, 0);
  assert.equal(ok.usage.monthlyTokens, 600);
  await store.insert(entry("u1", { totalTokens: 450 }));
  const err = await rejection(svc.checkLimits("u1"));
  assert.equal(err.details.limit, "monthly_tokens");
  assert.equal(err.details.resetsAt, "2026-04-01T00:00:00.000Z");
  assert.equal((await svc.checkLimits("u3")).usage.monthlyTokens, 0);
});

test("a previous month does not count", async () => {
  const { store, svc } = service({ monthlyTokens: 100 });
  await store.insert(entry("u1", { totalTokens: 99_999, createdAt: new Date("2026-02-28T23:00:00Z") }));
  assert.deepEqual((await svc.checkLimits("u1")).warnings, []);
});

test("the spend limit counts only requests with a known cost, and says how many costs were unknown", async () => {
  const { store, svc } = service({ monthlySpendUsd: 1 });
  await store.insert(entry("u1", { estimatedCostUsd: 0.5 }));
  await store.insert(entry("u1", { estimatedCostUsd: null, totalTokens: 1_000_000 }));
  await store.insert(entry("u1", { estimatedCostUsd: null }));
  const { usage, warnings } = await svc.checkLimits("u1");
  assert.equal(usage.monthlySpendUsd, 0.5);
  assert.equal(usage.unknownCostRequestsThisMonth, 2);
  assert.equal(warnings.length, 0);
  await store.insert(entry("u1", { estimatedCostUsd: 0.5 }));
  const err = await rejection(svc.checkLimits("u1"));
  assert.deepEqual({ l: err.details.limit, u: err.details.unit }, { l: "monthly_spend_usd", u: "USD" });
});

/* ------------------------------ recording ----------------------------- */

test("a failing store never breaks the request; the failure is logged without the payload", async () => {
  const logs = [];
  const svc = new UsageService({ store: { insert: async () => { throw new Error("db down"); } }, logger: { error: (m, x) => logs.push([m, x]), warn() {} } });
  assert.equal(await svc.record({ providerId: "groq", status: "success", prompt: "secret prompt text" }), null);
  assert.equal(logs[0][0], "ai_usage_record_failed");
  assert.ok(!JSON.stringify(logs).includes("secret prompt text"));
});

test("record, summary and history delegate to the store", async () => {
  const { store, svc } = service({});
  const saved = await svc.record(entry("u1"));
  assert.equal(saved.userId, "u1");
  assert.equal((await svc.summary({ userId: "u1" })).length, 1);
  assert.equal((await svc.history({ userId: "u1" })).length, 1);
  assert.equal(svc.limitsEnabled, false);
  assert.equal(new UsageService({ store, limits: { dailyTokens: 1 } }).limitsEnabled, true);
});
