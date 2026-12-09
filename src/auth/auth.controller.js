import { asyncHandler } from "../core/middleware/asyncHandler.js";
import { validateLogin, validateRegistration } from "./auth.validation.js";
import { loginUser, publicUser, registerUser } from "./auth.service.js";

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
