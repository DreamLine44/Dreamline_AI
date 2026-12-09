import mongoose from "mongoose";

const sourceSchema = new mongoose.Schema({
  title: { type: String, required: true, maxlength: 300 },
  url: { type: String, required: true, maxlength: 2048 }
}, { _id: false, versionKey: false });

const researchTaskSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  idempotencyKey: { type: String, required: true, maxlength: 128 },
  input: { type: String, required: true, maxlength: 4000 },
  model: { type: String, enum: ["mini", "pro"], required: true },
  providerRequestId: { type: String, default: null, maxlength: 200 },
  status: {
    type: String,
    enum: ["submitting", "pending", "in_progress", "completed", "failed"],
    required: true,
    default: "submitting"
  },
  report: { type: String, default: null, maxlength: 500000 },
  sources: { type: [sourceSchema], default: [] },
  usageCredits: { type: Number, min: 0, default: null },
  errorCode: { type: String, default: null, maxlength: 80 }
}, { timestamps: true, versionKey: false });

researchTaskSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
researchTaskSchema.index({ userId: 1, createdAt: -1 });

export const ResearchTask = mongoose.models.ResearchTask
  ?? mongoose.model("ResearchTask", researchTaskSchema);
