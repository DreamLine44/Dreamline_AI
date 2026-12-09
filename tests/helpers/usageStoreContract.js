import assert from "node:assert/strict";

// The behaviour every usage store must have. Run against the in-memory store always, and against
// the MongoDB store when a test database is provided, so the two cannot drift apart.
export function runUsageStoreContract(it, { createStore, newUserId, reset = async () => {} }) {
  const T = (iso) => new Date(iso);
  const entry = (userId, over = {}) => ({
    userId, requestType: "chat", providerId: "groq", model: "m1", modelRef: "groq:m1", status: "success",
    inputTokens: 10, outputTokens: 5, totalTokens: 15, usageSource: "provider",
    estimatedCostUsd: 0.001, costSource: "estimated_from_provider_pricing", durationMs: 100, fallbackUsed: false,
    attemptCount: 1, attempts: [{ providerId: "groq", model: "m1", outcome: "success", durationMs: 100 }],
    createdAt: T("2026-03-30T10:00:00Z"), ...over
  });

  it("insert stores the entry with its provenance fields intact", async () => {
    await reset();
    const store = createStore();
    const u = newUserId();
    const saved = await store.insert(entry(u, { usageSource: "estimated", estimatedCostUsd: null, costSource: "unknown" }));
    assert.equal(saved.usageSource, "estimated");
    assert.equal(saved.estimatedCostUsd, null);
    assert.equal(saved.costSource, "unknown");
    assert.equal(saved.attempts[0].outcome, "success");
    assert.ok(saved.createdAt instanceof Date);
  });

  it("totals sum tokens and known cost for one user since a moment, and count unknown-cost requests", async () => {
    await reset();
    const store = createStore();
    const [a, b] = [newUserId(), newUserId()];
    await store.insert(entry(a, { createdAt: T("2026-03-30T10:00:00Z") }));
    await store.insert(entry(a, { createdAt: T("2026-03-31T10:00:00Z"), totalTokens: 100, estimatedCostUsd: 0.01 }));
    await store.insert(entry(a, { createdAt: T("2026-03-31T11:00:00Z"), totalTokens: null, estimatedCostUsd: null }));
    await store.insert(entry(b, { createdAt: T("2026-03-31T12:00:00Z"), totalTokens: 9999 }));

    const since = await store.totals(a, T("2026-03-31T00:00:00Z"));
    assert.deepEqual({ r: since.requests, t: since.totalTokens, u: since.unknownCostRequests }, { r: 2, t: 100, u: 1 });
    assert.ok(Math.abs(since.costUsd - 0.01) < 1e-9);
    const all = await store.totals(a, T("2026-01-01T00:00:00Z"));
    assert.deepEqual({ r: all.requests, t: all.totalTokens }, { r: 3, t: 115 });
    assert.deepEqual(await store.totals(newUserId(), T("2026-01-01T00:00:00Z")), { requests: 0, totalTokens: 0, costUsd: 0, unknownCostRequests: 0 });
    assert.equal((await store.totals("not-a-valid-id", T("2026-01-01T00:00:00Z"))).requests, 0);
  });

  it("summaries group by period, provider and model and keep estimates visible", async () => {
    await reset();
    const store = createStore();
    const u = newUserId();
    await store.insert(entry(u, { createdAt: T("2026-03-30T10:00:00Z") }));
    await store.insert(entry(u, { createdAt: T("2026-03-30T11:00:00Z"), status: "failed", errorKind: "timeout", totalTokens: null, inputTokens: null, outputTokens: null, estimatedCostUsd: null, fallbackUsed: true }));
    await store.insert(entry(u, { createdAt: T("2026-03-31T23:30:00Z"), usageSource: "estimated" }));
    await store.insert(entry(u, { createdAt: T("2026-04-01T00:30:00Z"), providerId: "gemini", model: "g1", modelRef: "gemini:g1", totalTokens: 40, inputTokens: 30, outputTokens: 10 }));

    const daily = await store.summarize({ userId: u });
    assert.deepEqual(daily.map((r) => [r.period, r.providerId, r.model, r.requests]), [
      ["2026-03-30", "groq", "m1", 2], ["2026-03-31", "groq", "m1", 1], ["2026-04-01", "gemini", "g1", 1]
    ]);
    const d30 = daily[0];
    assert.deepEqual({ ok: d30.successes, bad: d30.failures, fb: d30.fallbacks, unk: d30.unknownCostRequests, tok: d30.totalTokens }, { ok: 1, bad: 1, fb: 1, unk: 1, tok: 15 });
    assert.equal(daily[1].estimatedUsageRequests, 1);

    const monthly = await store.summarize({ userId: u, granularity: "month" });
    assert.deepEqual(monthly.map((r) => [r.period, r.providerId, r.requests]), [["2026-03", "groq", 3], ["2026-04", "gemini", 1]]);
    assert.equal(monthly[0].totalTokens, 30);
  });

  it("summaries can be filtered by user, provider, model and time range", async () => {
    await reset();
    const store = createStore();
    const [a, b] = [newUserId(), newUserId()];
    await store.insert(entry(a));
    await store.insert(entry(a, { providerId: "gemini", model: "g1" }));
    await store.insert(entry(b));
    await store.insert(entry(a, { createdAt: T("2026-05-01T00:00:00Z") }));
    const count = async (f) => (await store.summarize(f)).reduce((s, r) => s + r.requests, 0);
    assert.equal(await count({}), 4, "no user filter: the whole system (for admin reporting)");
    assert.equal(await count({ userId: a }), 3);
    assert.equal(await count({ userId: a, providerId: "gemini" }), 1);
    assert.equal(await count({ userId: a, model: "m1" }), 2);
    assert.equal(await count({ userId: a, from: T("2026-04-01T00:00:00Z") }), 1);
    assert.equal(await count({ userId: a, to: T("2026-04-01T00:00:00Z") }), 2, "the end of the range is exclusive");
    assert.deepEqual(await store.summarize({ userId: "not-a-valid-id" }), []);
  });

  it("history is newest-first, paginates with a cursor, and never shows other users' entries", async () => {
    await reset();
    const store = createStore();
    const [a, b] = [newUserId(), newUserId()];
    for (let i = 1; i <= 5; i += 1) await store.insert(entry(a, { requestId: `r${i}`, createdAt: T(`2026-03-30T10:0${i}:00Z`) }));
    await store.insert(entry(b, { requestId: "other" }));
    const page1 = await store.history({ userId: a, limit: 2 });
    assert.deepEqual(page1.map((e) => e.requestId), ["r5", "r4"]);
    const page2 = await store.history({ userId: a, limit: 2, before: page1.at(-1).createdAt });
    assert.deepEqual(page2.map((e) => e.requestId), ["r3", "r2"]);
    assert.ok(!(await store.history({ userId: a, limit: 50 })).some((e) => e.requestId === "other"));
    assert.deepEqual(await store.history({ userId: "not-a-valid-id" }), []);
  });

  it("deleting a user's usage removes only that user's entries", async () => {
    await reset();
    const store = createStore();
    const [a, b] = [newUserId(), newUserId()];
    await store.insert(entry(a));
    await store.insert(entry(a));
    await store.insert(entry(b));
    assert.equal(await store.deleteForUser(a), 2);
    assert.equal((await store.history({ userId: a })).length, 0);
    assert.equal((await store.history({ userId: b })).length, 1);
    assert.equal(await store.deleteForUser("not-a-valid-id"), 0);
  });
}
