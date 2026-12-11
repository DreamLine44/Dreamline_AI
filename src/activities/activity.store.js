import mongoose from "mongoose";
import { Activity } from "../database/models/Activity.js";

const objectId = (id) => mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;

export class MongoActivityStore {
  list({ userId, limit = 50 }) {
    const owner = objectId(userId);
    if (!owner) return [];
    return Activity.find({ userId: owner })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean();
  }

  listActive({ userId, limit = 20 }) {
    const owner = objectId(userId);
    if (!owner) return [];
    return Activity.find({ userId: owner, status: { $in: ["planned", "in_progress", "paused"] } })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean();
  }

  async create({ userId, title, notes = "", status = "planned" }) {
    const owner = objectId(userId);
    if (!owner) return null;
    return (await Activity.create({ userId: owner, title, notes, status })).toObject();
  }

  update({ userId, activityId, changes }) {
    const id = objectId(activityId);
    const owner = objectId(userId);
    if (!id || !owner) return null;
    return Activity.findOneAndUpdate(
      { _id: id, userId: owner },
      { $set: changes },
      { returnDocument: "after", runValidators: true }
    ).lean();
  }

  async delete({ userId, activityId }) {
    const id = objectId(activityId);
    const owner = objectId(userId);
    if (!id || !owner) return false;
    const result = await Activity.deleteOne({ _id: id, userId: owner });
    return result.deletedCount === 1;
  }
}

export const mongoActivityStore = new MongoActivityStore();
