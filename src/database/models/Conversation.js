import mongoose from "mongoose";

const conversationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  title: { type: String, required: true, trim: true, maxlength: 120, default: "New conversation" },
  kind: { type: String, enum: ["general", "life"], default: "general", required: true },
  messageCount: { type: Number, required: true, default: 0 },
  sequenceCounter: { type: Number, required: true, default: 0 },
  lastMessageAt: { type: Date, default: Date.now },
  archived: { type: Boolean, default: false },
  pinned: { type: Boolean, default: false }
}, { timestamps: true, versionKey: false });

conversationSchema.index({ userId: 1, updatedAt: -1, _id: -1 });

export const Conversation = mongoose.models.Conversation ?? mongoose.model("Conversation", conversationSchema);
