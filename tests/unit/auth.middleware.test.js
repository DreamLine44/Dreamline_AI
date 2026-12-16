import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { createRequireAuth } from "../../src/auth/auth.middleware.js";
import { signAccessToken } from "../../src/auth/auth.tokens.js";
import { env } from "../../src/config/env.js";

const dbUser = { id: "u1", role: "user", status: "active" };
const claims = { iss: "universal-ai", aud: "universal-ai-client" };

async function run(token, loadUser = async () => dbUser, header = token === undefined ? undefined : `Bearer ${token}`) {
  const requireAuth = createRequireAuth({ loadUser });
  const req = { headers: header ? { authorization: header } : {} };
  let error;
  let called = false;
  await requireAuth(req, {}, (e) => { called = true; error = e; });
  assert.ok(called, "next() must be called");
  return { req, error };
}

test("missing or malformed Authorization header → 401 AUTH_REQUIRED", async () => {
  assert.equal((await run(undefined)).error.code, "AUTH_REQUIRED");
  assert.equal((await run("x", undefined, "Basic abc")).error.code, "AUTH_REQUIRED");
  assert.equal((await run("x", undefined, "Bearer")).error.code, "AUTH_REQUIRED");
});

test("garbage, wrong-secret, expired and alg=none tokens → 401 INVALID_ACCESS_TOKEN", async () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "u1", role: "admin", ...claims })}.`;
  const wrongSecret = jwt.sign({ sub: "u1" }, "x".repeat(40), { ...{ issuer: claims.iss, audience: claims.aud } });
  const expired = jwt.sign({ sub: "u1" }, env.jwtAccessSecret, { issuer: claims.iss, audience: claims.aud, expiresIn: -10 });
  const wrongAudience = jwt.sign({ sub: "u1" }, env.jwtAccessSecret, { issuer: claims.iss, audience: "someone-else" });

  for (const token of ["abc.def.ghi", none, wrongSecret, expired, wrongAudience]) {
    const { error } = await run(token);
    assert.equal(error.code, "INVALID_ACCESS_TOKEN", `token should be rejected: ${token.slice(0, 20)}`);
    assert.equal(error.statusCode, 401);
  }
});

test("a correctly-keyed token using a different algorithm (HS512) is rejected: the algorithm is pinned", async () => {
  const hs512 = jwt.sign({ sub: "u1" }, env.jwtAccessSecret, { algorithm: "HS512", issuer: claims.iss, audience: claims.aud });
  assert.equal((await run(hs512)).error.code, "INVALID_ACCESS_TOKEN");
});

test("a valid token for an active account passes and exposes the user", async () => {
  const token = signAccessToken(dbUser);
  const { req, error } = await run(token);
  assert.equal(error, undefined);
  assert.equal(req.user, dbUser);
  assert.equal(req.auth.userId, "u1");
});

test("the role comes from the database, not from the (possibly stale or forged) token", async () => {
  const token = jwt.sign({ sub: "u1", role: "admin" }, env.jwtAccessSecret, { issuer: claims.iss, audience: claims.aud });
  const { req } = await run(token);
  assert.equal(req.auth.role, "user");
});

test("disabled or deleted accounts are rejected immediately, even with an unexpired token", async () => {
  const token = signAccessToken(dbUser);
  assert.equal((await run(token, async () => ({ ...dbUser, status: "disabled" }))).error.code, "ACCOUNT_UNAVAILABLE");
  assert.equal((await run(token, async () => null)).error.code, "ACCOUNT_UNAVAILABLE");
});

test("tokens are rejected after password change revokes the session version", async () => {
  const token = signAccessToken({ ...dbUser, tokenVersion: 0 });
  const { error } = await run(token, async () => ({ ...dbUser, tokenVersion: 1 }));
  assert.equal(error.code, "SESSION_REVOKED");
  assert.equal(error.statusCode, 401);
});

test("a database failure while loading the account surfaces as an error, not as a success", async () => {
  const token = signAccessToken(dbUser);
  const { req, error } = await run(token, async () => { throw new Error("db down"); });
  assert.equal(error.message, "db down");
  assert.equal(req.user, undefined);
});
