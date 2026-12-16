import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  validateLogin,
  validatePasswordConfirmation,
  validateRegistration
} from "../../src/auth/auth.validation.js";

test("registration normalizes email and trims display name", () => {
  const result = validateRegistration({
    displayName: "  Alex  ",
    email: " ALEX@example.com ",
    password: "correct-horse-battery"
  });

  assert.equal(result.displayName, "Alex");
  assert.equal(result.email, "alex@example.com");
});

test("registration rejects short passwords", () => {
  assert.throws(
    () => validateRegistration({ displayName: "Alex", email: "alex@example.com", password: "short" }),
    { code: "VALIDATION_ERROR" }
  );
});

test("login rejects malformed credentials", () => {
  assert.throws(
    () => validateLogin({ email: "not-an-email", password: "x" }),
    { code: "INVALID_CREDENTIALS" }
  );
});

test("registration rejects passwords longer than 72 bytes instead of letting bcrypt truncate them", () => {
  const base = { displayName: "Alex", email: "alex@example.com" };

  assert.doesNotThrow(() => validateRegistration({ ...base, password: "a".repeat(72) }));
  assert.throws(() => validateRegistration({ ...base, password: "a".repeat(73) }), { code: "VALIDATION_ERROR" });
  // 40 two-byte characters = 80 bytes, even though only 40 characters long
  assert.throws(() => validateRegistration({ ...base, password: "é".repeat(40) }), { code: "VALIDATION_ERROR" });
});

test("login treats an over-long password as invalid credentials", () => {
  assert.throws(
    () => validateLogin({ email: "alex@example.com", password: "a".repeat(73) }),
    { code: "INVALID_CREDENTIALS" }
  );
});

test("account deletion password confirmation is bounded by bcrypt's byte limit", () => {
  assert.equal(validatePasswordConfirmation({ password: "a".repeat(72) }), "a".repeat(72));
  assert.throws(
    () => validatePasswordConfirmation({ password: "é".repeat(37) }),
    { code: "PASSWORD_REQUIRED" }
  );
  assert.throws(
    () => validatePasswordConfirmation({ password: { $ne: "" } }),
    { code: "PASSWORD_REQUIRED" }
  );
});

test("registration and login ignore non-string input (NoSQL-injection style payloads)", () => {
  assert.throws(
    () => validateLogin({ email: { $gt: "" }, password: { $ne: null } }),
    { code: "INVALID_CREDENTIALS" }
  );
  assert.throws(
    () => validateRegistration({ displayName: ["Alex"], email: { $ne: "" }, password: "correct-horse-battery" }),
    { code: "VALIDATION_ERROR" }
  );
});
