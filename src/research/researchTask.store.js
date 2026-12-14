import mongoose from "mongoose";
import { ResearchTask } from "../database/models/ResearchTask.js";

function objectId(id) {
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;
}

export class MongoResearchTaskStore {
  async findByIdempotencyKey({ userId, idempotencyKey }) {
    const owner = objectId(userId);
    if (!owner) return null;
    return ResearchTask.findOne({ userId: owner, idempotencyKey }).lean();
  }

  async create({ userId, idempotencyKey, input, model }) {
    const owner = objectId(userId);
    if (!owner) return null;
    return (await ResearchTask.create({ userId: owner, idempotencyKey, input, model })).toObject();
  }

  listRecent({ userId, limit, before }) {
    const owner = objectId(userId);
    if (!owner) return [];
    const query = { userId: owner };
    if (before) {
      const cursor = objectId(before);
      if (!cursor) return [];
      query._id = { $lt: cursor };
    }
    return ResearchTask.find(query)
      .sort({ _id: -1 })
      .limit(limit)
      .select("_id input model status usageCredits providers createdAt updatedAt")
      .lean();
  }

  findOwned({ userId, taskId }) {
    const owner = objectId(userId);
    const id = objectId(taskId);
    if (!owner || !id) return null;
    return ResearchTask.findOne({ _id: id, userId: owner }).lean();
  }

  async update({ userId, taskId, changes }) {
    const owner = objectId(userId);
    const id = objectId(taskId);
    if (!owner || !id) return null;
    return ResearchTask.findOneAndUpdate(
      { _id: id, userId: owner },
      { $set: changes },
      { returnDocument: "after", runValidators: true }
    ).lean();
  }

  updateProgress({ userId, taskId, changes }) {
    const owner = objectId(userId);
    const id = objectId(taskId);
    if (!owner || !id) return null;
    return ResearchTask.findOneAndUpdate(
      { _id: id, userId: owner, status: { $in: ["pending", "in_progress"] } },
      { $set: changes },
      { returnDocument: "after", runValidators: true }
    ).lean();
  }
}

export const mongoResearchTaskStore = new MongoResearchTaskStore();
