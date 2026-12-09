import mongoose from "mongoose";

// One document per AI request (the FINAL outcome, with a compact record of every attempt).
// Token numbers keep their provenance in `usageSource`: "provider" means the provider reported
// them, "estimated" means we filled them in. Costs are only estimated, and only when the
// provider published prices; `actualCostUsd` stays null until a provider reports real spend.

const attemptSchema = new mongoose.Schema({
  providerId: String,
  model: String,
  outcome: { type: String, enum: ["success", "failed", "skipped"] },
  errorKind: String,
  status: Number,
  durationMs: Number,
  reason: String
}, { _id: false });

const aiUsageSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  requestId: { type: String, maxlength: 100 },
  requestType: { type: String, default: "chat", maxlength: 40 },
  taskType: { type: String, maxlength: 20 },
  complexity: { type: String, maxlength: 10 },
  stream: { type: Boolean, default: false },

  providerId: { type: String, maxlength: 40 },
  model: { type: String, maxlength: 200 },
  modelRef: { type: String, maxlength: 260 },

  status: { type: String, enum: ["success", "failed", "cancelled"], required: true },
  errorKind: { type: String, maxlength: 40 },

  inputTokens: { type: Number, default: null },
  outputTokens: { type: Number, default: null },
  totalTokens: { type: Number, default: null },
  reasoningTokens: { type: Number, default: null },
  usageSource: { type: String, enum: ["provider", "estimated"], default: "estimated" },

  estimatedCostUsd: { type: Number, default: null },
  costSource: { type: String, maxlength: 60, default: "unknown" },
  actualCostUsd: { type: Number, default: null },

  durationMs: { type: Number, default: 0 },
  fallbackUsed: { type: Boolean, default: false },
  attemptCount: { type: Number, default: 0 },
  attempts: { type: [attemptSchema], default: [] }
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false });

aiUsageSchema.index({ userId: 1, createdAt: -1 });
aiUsageSchema.index({ providerId: 1, model: 1, createdAt: -1 });
// The retention (TTL) index on createdAt is managed at runtime by MongoUsageStore.syncRetention()
// so that changing AI_USAGE_RETENTION_DAYS actually takes effect on an existing collection.

export const AIUsage = mongoose.models.AIUsage ?? mongoose.model("AIUsage", aiUsageSchema);
