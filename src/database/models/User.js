import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { env } from "../../config/env.js";

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
    maxlength: 254,
    index: true
  },
  displayName: {
    type: String,
    required: true,
    trim: true,
    minlength: 2,
    maxlength: 80
  },
  passwordHash: {
    type: String,
    required: true,
    select: false
  },
  role: {
    type: String,
    enum: ["user", "admin"],
    default: "user"
  },
  status: {
    type: String,
    enum: ["active", "disabled"],
    default: "active"
  },
  tokenVersion: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    select: false
  }
}, { timestamps: true, versionKey: false });

userSchema.methods.comparePassword = function comparePassword(password) {
  return bcrypt.compare(password, this.passwordHash);
};

userSchema.statics.hashPassword = function hashPassword(password) {
  return bcrypt.hash(password, env.bcryptRounds);
};

export const User = mongoose.model("User", userSchema);
