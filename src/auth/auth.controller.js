import { asyncHandler } from "../core/middleware/asyncHandler.js";
import { validateLogin, validatePasswordConfirmation, validatePasswordChange, validateRegistration } from "./auth.validation.js";
import { changePassword, deleteAccount, loginUser, publicUser, registerUser } from "./auth.service.js";
import bcrypt from "bcryptjs";
import { AppError } from "../core/errors/AppError.js";
import { mongoUserStore } from "./user.store.js";

export const register = asyncHandler(async (req, res) => {
  const result = await registerUser(validateRegistration(req.body));
  res.status(201).json({ success: true, data: result });
});

export const login = asyncHandler(async (req, res) => {
  const result = await loginUser(validateLogin(req.body));
  res.status(200).json({ success: true, data: result });
});

// requireAuth has already loaded and verified the account.
export const me = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: { user: publicUser(req.user) } });
});

export const updatePassword = asyncHandler(async (req, res) => {
  const result = await changePassword({ userId: req.auth.userId, ...validatePasswordChange(req.body) });
  res.status(200).json({ success: true, data: result });
});

export const removeAccount = asyncHandler(async (req, res) => {
  const password = validatePasswordConfirmation(req.body);
  const user = await mongoUserStore.findByIdWithPassword(req.auth.userId);
  if (!user) throw new AppError("This account is not available.", 404, "ACCOUNT_NOT_FOUND");
  if (!await bcrypt.compare(password, user.passwordHash)) {
    throw new AppError("The password is incorrect.", 401, "INVALID_CURRENT_PASSWORD");
  }
  const result = await deleteAccount({ userId: req.auth.userId });
  res.status(200).json({ success: true, data: result });
});
