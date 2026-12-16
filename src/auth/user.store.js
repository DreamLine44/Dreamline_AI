import mongoose from "mongoose";
import { User } from "../database/models/User.js";

// The only place the auth layer touches Mongoose. Services receive a store with this
// shape, which keeps them unit-testable without a database.
export const mongoUserStore = {
  findByEmailWithPassword(email) {
    return User.findOne({ email }).select("+passwordHash +tokenVersion");
  },

  async findById(id) {
    if (!mongoose.isValidObjectId(id)) return null;
    return User.findById(id).select("+tokenVersion");
  },

  async findByIdWithPassword(id) {
    if (!mongoose.isValidObjectId(id)) return null;
    return User.findById(id).select("+passwordHash +tokenVersion");
  },

  create(data) {
    return User.create(data);
  },

  async updatePassword(id, passwordHash) {
    if (!mongoose.isValidObjectId(id)) return null;
    return User.findByIdAndUpdate(
      id,
      { $set: { passwordHash }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after", runValidators: true }
    ).select("+tokenVersion");
  },

  async deleteById(id) {
    if (!mongoose.isValidObjectId(id)) return false;
    const deleted = await User.findByIdAndDelete(id);
    return Boolean(deleted);
  }
};
