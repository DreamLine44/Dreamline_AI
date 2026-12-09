import mongoose from "mongoose";

const activitySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  title: { type: String, required: true, trim: true, maxlength: 180 },
  notes: { type: String, trim: true, maxlength: 2000, default: "" },
  status: {
    type: String,
    enum: ["planned", "in_progress", "paused", "completed"],
    default: "planned"
  }
}, { timestamps: true, versionKey: false });

activitySchema.index({ userId: 1, status: 1, updatedAt: -1 });

export const Activity = mongoose.models.Activity ?? mongoose.model("Activity", activitySchema);
