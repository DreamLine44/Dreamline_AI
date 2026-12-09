import mongoose from "mongoose";

const sourceSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 300 },
  url: {
    type: String,
    required: true,
    maxlength: 2048,
    validate: {
      validator: (value) => {
        try {
          const url = new URL(value);
          return url.protocol === "https:" && !url.username && !url.password;
        } catch {
          return false;
        }
      },
      message: "Research source URLs must use HTTPS."
    }
  },
  publishedAt: { type: String, maxlength: 100 },
  domain: { type: String, required: true, trim: true, lowercase: true, maxlength: 253 },
  provider: { type: String, trim: true, lowercase: true, maxlength: 64, match: /^[a-z][a-z0-9_-]*$/ },
  retrievedAt: {
    type: String,
    maxlength: 40,
    validate: {
      validator: (value) => !value || Number.isFinite(Date.parse(value)),
      message: "Research retrieval times must be valid dates."
    }
  }
}, { _id: false, versionKey: false });

const conversationMessageSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation", required: true },
  sequence: { type: Number, required: true },
  role: { type: String, enum: ["user", "assistant"], required: true },
  content: { type: String, required: true, maxlength: 262144 },
  sources: {
    type: [sourceSchema],
    default: [],
    validate: {
      validator: (sources) => sources.length <= 5,
      message: "A message may include at most five research sources."
    }
  }
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false });

conversationMessageSchema.index({ conversationId: 1, sequence: -1 }, { unique: true });
conversationMessageSchema.index({ userId: 1, conversationId: 1, sequence: -1 });

export const ConversationMessage = mongoose.models.ConversationMessage
  ?? mongoose.model("ConversationMessage", conversationMessageSchema);
