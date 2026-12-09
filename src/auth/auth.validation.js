import { AppError } from "../core/errors/AppError.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// bcrypt silently ignores everything after byte 72, so longer passwords are refused instead of truncated.
const PASSWORD_MAX_BYTES = 72;
const passwordBytes = (password) => Buffer.byteLength(password, "utf8");

export function validateRegistration(body = {}) {
  const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  const errors = [];
  if (displayName.length < 2 || displayName.length > 80) {
    errors.push({ field: "displayName", message: "Display name must be 2–80 characters." });
  }
  if (!EMAIL_RE.test(email) || email.length > 254) {
    errors.push({ field: "email", message: "Enter a valid email address." });
  }
  if (password.length < 10) {
    errors.push({ field: "password", message: "Password must be at least 10 characters." });
  } else if (passwordBytes(password) > PASSWORD_MAX_BYTES) {
    errors.push({ field: "password", message: "Password must be at most 72 bytes (about 72 characters; some symbols and non-Latin letters use more than one byte)." });
  }

  if (errors.length) throw new AppError("Please correct the supplied fields.", 400, "VALIDATION_ERROR", errors);
  return { displayName, email, password };
}

export function validateLogin(body = {}) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (!EMAIL_RE.test(email) || !password || passwordBytes(password) > PASSWORD_MAX_BYTES) {
    throw new AppError("Email or password is incorrect.", 401, "INVALID_CREDENTIALS");
  }
  return { email, password };
}
