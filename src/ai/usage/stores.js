import mongoose from "mongoose";
import { AIUsage } from "../../database/models/AIUsage.js";

// Two interchangeable stores behind one contract (tested against both):
//   insert(entry)                        -> stored entry
//   totals(userId, since)                -> { requests, totalTokens, costUsd, unknownCostRequests }
//   summarize({ userId, providerId, model, from, to, granularity }) -> rows per period/provider/model
//   history({ userId, limit, before })   -> newest-first entries (cursor: `before` = createdAt ISO)
//   deleteForUser(userId)                -> number deleted (account deletion / privacy)

const periodKey = (date, granularity) => date.toISOString().slice(0, granularity === "month" ? 7 : 10);

const emptyRow = (period, providerId, model) => ({
  period, providerId, model, requests: 0, successes: 0, failures: 0, fallbacks: 0,
  inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, unknownCostRequests: 0, estimatedUsageRequests: 0
});

function addToRow(row, e) {
  row.requests += 1;
  if (e.status === "success") row.successes += 1;
  if (e.status === "failed") row.failures += 1;
  if (e.fallbackUsed) row.fallbacks += 1;
  row.inputTokens += e.inputTokens ?? 0;
  row.outputTokens += e.outputTokens ?? 0;
  row.totalTokens += e.totalTokens ?? 0;
  if (e.estimatedCostUsd == null) row.unknownCostRequests += 1;
  else row.costUsd += e.estimatedCostUsd;
  if (e.usageSource === "estimated") row.estimatedUsageRequests += 1;
}

export class MemoryUsageStore {
  #entries = [];
  #seq = 0;

  async insert(entry) {
    const stored = { ...entry, id: String(++this.#seq), createdAt: entry.createdAt ?? new Date() };
    this.#entries.push(stored);
    return stored;
  }

  async totals(userId, since) {
    const rows = this.#entries.filter((e) => String(e.userId) === String(userId) && e.createdAt >= since);
    return {
      requests: rows.length,
      totalTokens: rows.reduce((s, e) => s + (e.totalTokens ?? 0), 0),
      costUsd: rows.reduce((s, e) => s + (e.estimatedCostUsd ?? 0), 0),
      unknownCostRequests: rows.filter((e) => e.estimatedCostUsd == null).length
    };
  }

  async summarize({ userId, providerId, model, from, to, granularity = "day" } = {}) {
    const map = new Map();
    for (const e of this.#entries) {
      if (userId && String(e.userId) !== String(userId)) continue;
      if (providerId && e.providerId !== providerId) continue;
      if (model && e.model !== model) continue;
      if (from && e.createdAt < from) continue;
      if (to && e.createdAt >= to) continue;
      const key = `${periodKey(e.createdAt, granularity)}|${e.providerId}|${e.model}`;
      if (!map.has(key)) map.set(key, emptyRow(periodKey(e.createdAt, granularity), e.providerId, e.model));
      addToRow(map.get(key), e);
    }
    return [...map.values()].sort((a, b) => a.period.localeCompare(b.period) || String(a.providerId).localeCompare(String(b.providerId)) || String(a.model).localeCompare(String(b.model)));
  }

  async history({ userId, limit = 50, before } = {}) {
    return this.#entries
      .filter((e) => String(e.userId) === String(userId) && (!before || e.createdAt < new Date(before)))
      .sort((a, b) => b.createdAt - a.createdAt || Number(b.id) - Number(a.id))
      .slice(0, limit);
  }

  async deleteForUser(userId) {
    const before = this.#entries.length;
    this.#entries = this.#entries.filter((e) => String(e.userId) !== String(userId));
    return before - this.#entries.length;
  }
}

const toObjectId = (userId) => (mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(String(userId)) : null);

export class MongoUsageStore {
  async insert(entry) {
    const doc = await AIUsage.create({ ...entry, userId: entry.userId ? toObjectId(entry.userId) : null });
    return doc.toObject();
  }

  async totals(userId, since) {
    const id = toObjectId(userId);
    if (!id) return { requests: 0, totalTokens: 0, costUsd: 0, unknownCostRequests: 0 };
    const [row] = await AIUsage.aggregate([
      { $match: { userId: id, createdAt: { $gte: since } } },
      { $group: {
        _id: null,
        requests: { $sum: 1 },
        totalTokens: { $sum: { $ifNull: ["$totalTokens", 0] } },
        costUsd: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
        unknownCostRequests: { $sum: { $cond: [{ $eq: ["$estimatedCostUsd", null] }, 1, 0] } }
      } }
    ]);
    return row ? { requests: row.requests, totalTokens: row.totalTokens, costUsd: row.costUsd, unknownCostRequests: row.unknownCostRequests } : { requests: 0, totalTokens: 0, costUsd: 0, unknownCostRequests: 0 };
  }

  async summarize({ userId, providerId, model, from, to, granularity = "day" } = {}) {
    const match = {};
    if (userId) {
      const id = toObjectId(userId);
      if (!id) return [];
      match.userId = id;
    }
    if (providerId) match.providerId = providerId;
    if (model) match.model = model;
    if (from || to) match.createdAt = { ...(from && { $gte: from }), ...(to && { $lt: to }) };
    const format = granularity === "month" ? "%Y-%m" : "%Y-%m-%d";
    const rows = await AIUsage.aggregate([
      { $match: match },
      { $group: {
        _id: { period: { $dateToString: { format, date: "$createdAt", timezone: "UTC" } }, providerId: "$providerId", model: "$model" },
        requests: { $sum: 1 },
        successes: { $sum: { $cond: [{ $eq: ["$status", "success"] }, 1, 0] } },
        failures: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
        fallbacks: { $sum: { $cond: ["$fallbackUsed", 1, 0] } },
        inputTokens: { $sum: { $ifNull: ["$inputTokens", 0] } },
        outputTokens: { $sum: { $ifNull: ["$outputTokens", 0] } },
        totalTokens: { $sum: { $ifNull: ["$totalTokens", 0] } },
        costUsd: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
        unknownCostRequests: { $sum: { $cond: [{ $eq: ["$estimatedCostUsd", null] }, 1, 0] } },
        estimatedUsageRequests: { $sum: { $cond: [{ $eq: ["$usageSource", "estimated"] }, 1, 0] } }
      } },
      { $sort: { "_id.period": 1, "_id.providerId": 1, "_id.model": 1 } }
    ]);
    return rows.map(({ _id, ...rest }) => ({ period: _id.period, providerId: _id.providerId, model: _id.model, ...rest }));
  }

  async history({ userId, limit = 50, before } = {}) {
    const id = toObjectId(userId);
    if (!id) return [];
    const filter = { userId: id, ...(before && { createdAt: { $lt: new Date(before) } }) };
    return AIUsage.find(filter).sort({ createdAt: -1, _id: -1 }).limit(Math.min(limit, 200)).lean();
  }

  async deleteForUser(userId) {
    const id = toObjectId(userId);
    if (!id) return 0;
    return (await AIUsage.deleteMany({ userId: id })).deletedCount;
  }

  /** Applies AI_USAGE_RETENTION_DAYS to an existing collection (0 = keep forever). */
  async syncRetention(days) {
    const name = "usage_ttl";
    const collection = AIUsage.collection;
    const existing = (await collection.indexes().catch(() => [])).find((i) => i.name === name);
    if (!days) {
      if (existing) await collection.dropIndex(name);
      return { retentionDays: 0 };
    }
    const seconds = Math.round(days * 86400);
    if (existing && existing.expireAfterSeconds === seconds) return { retentionDays: days };
    if (existing) await AIUsage.db.db.command({ collMod: collection.collectionName, index: { name, expireAfterSeconds: seconds } });
    else await collection.createIndex({ createdAt: 1 }, { name, expireAfterSeconds: seconds });
    return { retentionDays: days };
  }
}
