import mongoose from "mongoose";
import { User } from "../database/models/User.js";

// The only place the auth layer touches Mongoose. Services receive a store with this
// shape, which keeps them unit-testable without a database.
export const mongoUserStore = {
  findByEmailWithPassword(email) {
    return User.findOne({ email }).select("+passwordHash");
  },

  async findById(id) {
    if (!mongoose.isValidObjectId(id)) return null;
    return User.findById(id);
  },

  create(data) {
    return User.create(data);
  }
};
