import mongoose from "mongoose";
import { LifeMemory } from "../database/models/LifeMemory.js";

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

  listForContext({ userId, limit = 40 } = {}) {
    const owner = objectId(userId);
    if (!owner) return [];
    return LifeMemory.find({ userId: owner })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean();
  }

  async create({ userId, ...fields }) {
    const owner = objectId(userId);
    if (!owner) return null;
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
