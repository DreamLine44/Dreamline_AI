import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { createAuthService } from "../../src/auth/auth.service.js";
import { verifyAccessToken } from "../../src/auth/auth.tokens.js";
import { env } from "../../src/config/env.js";

// In-memory stand-in for the Mongo store; mimics the unique-email index with an E11000 error.
function fakeStore() {
  const users = new Map();
  let nextId = 1;
  return {
    users,
    async findByEmailWithPassword(email) { return users.get(email) ?? null; },
    async findById(id) { return [...users.values()].find((u) => u.id === id) ?? null; },
    async create(data) {
      if (users.has(data.email)) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      const user = { id: String(nextId++), role: "user", status: "active", createdAt: new Date(), ...data };
      users.set(data.email, user);
      return user;
    }
  };
}

// bcrypt wrapper that counts compare() calls so we can prove the timing-equalising path runs.
function countingHasher() {
  const hasher = { compares: 0, hash: (...a) => bcrypt.hash(...a), compare(...a) { hasher.compares += 1; return bcrypt.compare(...a); } };
  return hasher;
}

const input = { displayName: "Alex", email: "alex@example.com", password: "correct-horse-battery" };

test("register stores a bcrypt hash (never the password) and returns a verifiable token without leaking the hash", async () => {
  const store = fakeStore();
  const service = createAuthService({ store });
  const result = await service.registerUser(input);

  assert.match(store.users.get(input.email).passwordHash, /^\$2[aby]\$04\$/);
  assert.notEqual(store.users.get(input.email).passwordHash, input.password);
  assert.equal(JSON.stringify(result).includes("passwordHash"), false);
  assert.equal(verifyAccessToken(result.accessToken).sub, result.user.id);
});

test("registering the same email twice gives 409 EMAIL_ALREADY_EXISTS", async () => {
  const service = createAuthService({ store: fakeStore() });
  await service.registerUser(input);
  await assert.rejects(() => service.registerUser(input), { code: "EMAIL_ALREADY_EXISTS", statusCode: 409 });
});

test("unexpected store errors are rethrown, not disguised as duplicates", async () => {
  const store = fakeStore();
  store.create = async () => { throw new Error("db exploded"); };
  await assert.rejects(() => createAuthService({ store }).registerUser(input), /db exploded/);
});

test("login succeeds with the right password and fails with INVALID_CREDENTIALS otherwise", async () => {
  const service = createAuthService({ store: fakeStore() });
  await service.registerUser(input);

  const ok = await service.loginUser({ email: input.email, password: input.password });
  assert.ok(ok.accessToken);
  await assert.rejects(() => service.loginUser({ email: input.email, password: "wrong-password-1" }), { code: "INVALID_CREDENTIALS", statusCode: 401 });
});

test("unknown email and disabled account both run a password comparison and return the same error", async () => {
  const store = fakeStore();
  const hasher = countingHasher();
  const service = createAuthService({ store, hasher });
  await service.registerUser(input);
  store.users.get(input.email).status = "disabled";

  const unknown = await service.loginUser({ email: "ghost@example.com", password: "correct-horse-battery" }).catch((e) => e);
  const disabled = await service.loginUser({ email: input.email, password: input.password }).catch((e) => e);

  assert.equal(hasher.compares, 2);
  assert.equal(unknown.code, "INVALID_CREDENTIALS");
  assert.equal(disabled.code, "INVALID_CREDENTIALS");
  assert.equal(unknown.message, disabled.message);
});

test("access tokens carry the configured claims and expire", async () => {
  const service = createAuthService({ store: fakeStore() });
  const { accessToken } = await service.registerUser(input);
  const payload = verifyAccessToken(accessToken);

  assert.equal(payload.iss, "universal-ai");
  assert.equal(payload.aud, "universal-ai-client");
  assert.ok(payload.exp - payload.iat <= 15 * 60 && payload.exp > payload.iat);
  assert.equal(env.jwtAccessExpiresIn, "15m");
});
