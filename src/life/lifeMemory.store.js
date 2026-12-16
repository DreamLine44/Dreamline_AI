import mongoose from "mongoose";
import { LifeMemory } from "../database/models/LifeMemory.js";
import { lifeMemoryDateRangeForQuery } from "./lifeMemoryDates.js";

const objectId = (id) => mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;

export class MongoLifeMemoryStore {
  list({ userId, limit = 50, before } = {}) {
    const owner = objectId(userId);
    if (!owner) return [];
    const query = { userId: owner };
    if (before) {
      const cursor = objectId(before);
      if (!cursor) return [];
      query._id = { $lt: cursor };
    }
    return LifeMemory.find(query).sort({ _id: -1 }).limit(limit).lean();
  }

  listForContext({ userId, limit = 40, query, timeZone = "UTC" } = {}) {
    const owner = objectId(userId);
    if (!owner) return { memories: [], matchingPeriodCount: null };
    const range = lifeMemoryDateRangeForQuery(query, new Date(), timeZone);
    const periodFilter = range ? {
      userId: owner,
      $or: [
        { occurredAt: { $gte: range.occurredStart, $lt: range.occurredEnd } },
        {
          occurredAt: null,
          createdAt: { $gte: range.start, $lt: range.end }
        }
      ]
    } : null;
    const lookups = [
      LifeMemory.find({ userId: owner })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(limit)
        .lean(),
      LifeMemory.find({ userId: owner, category: { $in: ["profile", "social", "value", "preference", "health"] } })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(40)
        .lean()
    ];
    if (periodFilter) {
      lookups.push(
        LifeMemory.find(periodFilter)
          .sort({ createdAt: -1, _id: -1 })
          .limit(100)
          .lean(),
        LifeMemory.countDocuments(periodFilter)
      );
    }
    return Promise.all(lookups).then(([recent, foundations, dated = [], matchingPeriodCount = null]) => {
      const byId = new Map();
      for (const memory of [...foundations, ...recent, ...dated]) byId.set(String(memory._id), memory);
      return {
        memories: [...byId.values()],
        matchingPeriodCount
      };
    });
  }

  async create({ userId, sourceMessageId, ...fields }) {
    const owner = objectId(userId);
    if (!owner) return null;
    const source = sourceMessageId === undefined || sourceMessageId === null
      ? null
      : objectId(sourceMessageId);
    if (sourceMessageId !== undefined && sourceMessageId !== null && !source) {
      throw new TypeError("sourceMessageId must be a valid message identifier.");
    }
    if (source) {
      try {
        return await LifeMemory.findOneAndUpdate(
          { userId: owner, sourceMessageId: source },
          { $setOnInsert: { userId: owner, sourceMessageId: source, ...fields } },
          { upsert: true, returnDocument: "after", runValidators: true }
        ).lean();
      } catch (error) {
        if (error?.code !== 11000) throw error;
        return LifeMemory.findOne({ userId: owner, sourceMessageId: source }).lean();
      }
    }
    return (await LifeMemory.create({ userId: owner, ...fields })).toObject();
  }

  update({ userId, memoryId, changes }) {
    const id = objectId(memoryId);
    const owner = objectId(userId);
    if (!id || !owner) return null;
    return LifeMemory.findOneAndUpdate(
      { _id: id, userId: owner },
      { $set: changes },
      { returnDocument: "after", runValidators: true }
    ).lean();
  }

  async delete({ userId, memoryId }) {
    const id = objectId(memoryId);
    const owner = objectId(userId);
    if (!id || !owner) return false;
    const result = await LifeMemory.deleteOne({ _id: id, userId: owner });
    return result.deletedCount === 1;
  }
}

export const mongoLifeMemoryStore = new MongoLifeMemoryStore();
