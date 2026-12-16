import mongoose from "mongoose";

export const LIFE_MEMORY_CATEGORIES = Object.freeze([
  "profile",
  "social",
  "value",
  "preference",
  "experience",
  "health",
  "hygiene",
  "activity",
  "purchase",
  "ledger",
  "milestone",
  "dream",
  "goal",
  "plan",
  "reflection"
]);

const lifeMemorySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  sourceMessageId: { type: mongoose.Schema.Types.ObjectId, ref: "ConversationMessage", default: undefined },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  content: { type: String, required: true, trim: true, maxlength: 32000 },
  category: { type: String, enum: LIFE_MEMORY_CATEGORIES, required: true },
  occurredAt: { type: Date, default: null },
  tags: { type: [String], default: [], maxlength: 8 }
}, { timestamps: true, versionKey: false });

lifeMemorySchema.index({ userId: 1, _id: -1 });
lifeMemorySchema.index({ userId: 1, updatedAt: -1 });
lifeMemorySchema.index({ userId: 1, category: 1, updatedAt: -1 });
lifeMemorySchema.index({ userId: 1, createdAt: 1 });
lifeMemorySchema.index({ userId: 1, occurredAt: 1 });
lifeMemorySchema.index(
  { userId: 1, sourceMessageId: 1 },
  { unique: true, partialFilterExpression: { sourceMessageId: { $type: "objectId" } } }
);

export const LifeMemory = mongoose.models.LifeMemory
  ?? mongoose.model("LifeMemory", lifeMemorySchema);
