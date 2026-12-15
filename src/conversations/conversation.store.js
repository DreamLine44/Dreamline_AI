import mongoose from "mongoose";
import { Conversation } from "../database/models/Conversation.js";
import { ConversationMessage } from "../database/models/ConversationMessage.js";

const objectId = (id) => mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : null;

export class MongoConversationStore {
  async create({ userId, title = "New conversation", kind = "general" }) {
    const conversation = await Conversation.create({ userId: objectId(userId), title, kind });
    return conversation.toObject();
  }

  async list({ userId, limit, before, archived = false }) {
    const filter = { userId: objectId(userId), archived: archived ? true : { $ne: true } };
    if (before) {
      filter.$or = [
        { updatedAt: { $lt: before.updatedAt } },
        { updatedAt: before.updatedAt, _id: { $lt: objectId(before.id) } }
      ];
    }
    return Conversation.find(filter)
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean();
  }

  async search({ userId, query, limit, archived = false }) {
    const owner = objectId(userId);
    if (!owner) return [];
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const [messageMatches, titleMatches] = await Promise.all([
      ConversationMessage.aggregate([
        { $match: { userId: owner, content: { $regex: escaped, $options: "i" } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: "$conversationId", message: { $first: "$$ROOT" } } },
        { $lookup: { from: Conversation.collection.name, localField: "_id", foreignField: "_id", as: "conversation" } },
        { $unwind: "$conversation" },
        { $match: { "conversation.userId": owner, ...(archived ? { "conversation.archived": true } : { "conversation.archived": { $ne: true } }) } },
        { $sort: { "conversation.updatedAt": -1 } },
        { $limit: limit }
      ]),
      Conversation.find({
        userId: owner,
        ...(archived ? { archived: true } : { archived: { $ne: true } }),
        title: { $regex: escaped, $options: "i" }
      }).sort({ updatedAt: -1 }).limit(limit).lean()
    ]);
    const byId = new Map(messageMatches.map((result) => [String(result.conversation._id), result]));
    for (const conversation of titleMatches) {
      if (!byId.has(String(conversation._id))) {
        byId.set(String(conversation._id), { conversation, message: null });
      }
    }
    return [...byId.values()]
      .sort((left, right) => new Date(right.conversation.updatedAt) - new Date(left.conversation.updatedAt))
      .slice(0, limit);
  }

  findById({ userId, conversationId }) {
    const id = objectId(conversationId);
    if (!id) return null;
    return Conversation.findOne({ _id: id, userId: objectId(userId) }).lean();
  }

  async listMessages({ userId, conversationId, limit, before }) {
    const query = { userId: objectId(userId), conversationId: objectId(conversationId) };
    if (before !== undefined) query.sequence = { $lt: before };
    const messages = await ConversationMessage.find(query)
      .sort({ sequence: -1 })
      .limit(limit)
      .lean();
    return messages.reverse();
  }

  async addMessage({ userId, conversationId, role, content, initialTitle, sources = [] }) {
    const id = objectId(conversationId);
    const owner = objectId(userId);
    if (!id || !owner) return null;
    const now = new Date();
    if (initialTitle) {
      await Conversation.updateOne(
        { _id: id, userId: owner, messageCount: 0, title: "New conversation" },
        { $set: { title: initialTitle, updatedAt: now } }
      );
    }
    const options = {
      returnDocument: "after",
      updatePipeline: true,
      projection: { title: 1, kind: 1, messageCount: 1, sequenceCounter: 1, createdAt: 1, updatedAt: 1, lastMessageAt: 1 }
    };
    const updated = await Conversation.findOneAndUpdate(
      { _id: id, userId: owner },
      [{
        $set: {
          messageCount: { $add: [{ $ifNull: ["$messageCount", 0] }, 1] },
          sequenceCounter: {
            $add: [{ $ifNull: ["$sequenceCounter", { $ifNull: ["$messageCount", 0] }] }, 1]
          },
          lastMessageAt: now,
          updatedAt: now
        }
      }],
      options
    ).lean();
    if (!updated) return null;
    const message = await ConversationMessage.create({
      userId: owner,
      conversationId: id,
      sequence: updated.sequenceCounter,
      role,
      content,
      sources
    });
    return { message: message.toObject(), conversation: updated };
  }

  async updateMessage({ userId, conversationId, messageId, content }) {
    const id = objectId(conversationId);
    const message = objectId(messageId);
    const owner = objectId(userId);
    if (!id || !message || !owner) return null;
    const updated = await ConversationMessage.findOneAndUpdate(
      { _id: message, userId: owner, conversationId: id, role: "user" },
      { $set: { content, sources: [] } },
      { returnDocument: "after", runValidators: true }
    ).lean();
    if (updated) {
      await Conversation.updateOne({ _id: id, userId: owner }, { $set: { updatedAt: new Date() } });
    }
    return updated;
  }

  async deleteMessage({ userId, conversationId, messageId }) {
    const id = objectId(conversationId);
    const message = objectId(messageId);
    const owner = objectId(userId);
    if (!id || !message || !owner) return null;
    const deleted = await ConversationMessage.findOneAndDelete({
      _id: message,
      userId: owner,
      conversationId: id
    }).lean();
    if (!deleted) return null;
    const latest = await ConversationMessage.findOne({ userId: owner, conversationId: id })
      .sort({ sequence: -1 })
      .select("createdAt")
      .lean();
    const conversation = await Conversation.findOne({ _id: id, userId: owner }).select("createdAt").lean();
    if (conversation) {
      await Conversation.updateOne(
        { _id: id, userId: owner },
        {
          $inc: { messageCount: -1 },
          $set: { lastMessageAt: latest?.createdAt ?? conversation.createdAt, updatedAt: new Date() }
        }
      );
    }
    return deleted;
  }

  updateTitle({ userId, conversationId, title }) {
    const id = objectId(conversationId);
    if (!id) return null;
    return Conversation.findOneAndUpdate(
      { _id: id, userId: objectId(userId) },
      { $set: { title, updatedAt: new Date() } },
      { returnDocument: "after" }
    ).lean();
  }

  updateFlags({ userId, conversationId, archived, pinned }) {
    const id = objectId(conversationId);
    const owner = objectId(userId);
    if (!id || !owner) return null;
    const changes = {};
    if (typeof archived === "boolean") changes.archived = archived;
    if (typeof pinned === "boolean") changes.pinned = pinned;
    if (!Object.keys(changes).length) return null;
    return Conversation.findOneAndUpdate(
      { _id: id, userId: owner },
      { $set: { ...changes, updatedAt: new Date() } },
      { returnDocument: "after" }
    ).lean();
  }

  async delete({ userId, conversationId }) {
    const id = objectId(conversationId);
    const owner = objectId(userId);
    if (!id || !owner) return false;
    const conversation = await Conversation.findOne({ _id: id, userId: owner }).select("_id").lean();
    if (!conversation) return false;
    await ConversationMessage.deleteMany({ conversationId: id, userId: owner });
    await Conversation.deleteOne({ _id: id, userId: owner });
    return true;
  }
}

export const mongoConversationStore = new MongoConversationStore();
