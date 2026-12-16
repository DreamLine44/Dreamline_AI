// Runs the real auth flow against a real MongoDB. Skipped (and reported as skipped) unless
// MONGODB_TEST_URI is set. The database name must contain "test" because the users
// collection is wiped before the run.
//
//   MONGODB_TEST_URI=mongodb://127.0.0.1:27017/universal_ai_test npm test
import { withMongoDatabase } from "../helpers/setupEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_auth_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("auth against a real MongoDB", { skip }, () => {
  let server, base, mongoose, User;

  const post = (path, body) => fetch(`${base}/api/v1${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const remove = (path, token, body) => fetch(`${base}/api/v1${path}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const me = (token) => fetch(`${base}/api/v1/auth/me`, { headers: { authorization: `Bearer ${token}` } });
  const creds = { displayName: "Alex", email: "alex@example.com", password: "correct-horse-battery" };

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ User } = await import("../../src/database/models/User.js"));
    await User.deleteMany({});
    await User.syncIndexes();
    const { createApp } = await import("../../src/app.js");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await User?.deleteMany({});
    await mongoose?.disconnect();
  });

  it("registers, rejects duplicates (case-insensitive), logs in and reads /me", async () => {
    const reg = await post("/auth/register", creds);
    const regBody = await reg.json();
    assert.equal(reg.status, 201);
    assert.equal(JSON.stringify(regBody).includes("passwordHash"), false);

    const dup = await post("/auth/register", { ...creds, email: "ALEX@example.com" });
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).error.code, "EMAIL_ALREADY_EXISTS");

    const login = await post("/auth/login", { email: creds.email, password: creds.password });
    const { data } = await login.json();
    assert.equal(login.status, 200);

    const profile = await me(data.accessToken);
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).data.user.email, creds.email);

    const bad = await post("/auth/login", { email: creds.email, password: "wrong-password-1" });
    assert.equal(bad.status, 401);
  });

  it("readiness reports ready when MongoDB answers a ping", async () => {
    const response = await fetch(`${base}/api/v1/health/ready`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.status, "ready");
  });

  it("stores only a bcrypt hash", async () => {
    const stored = await User.findOne({ email: creds.email }).select("+passwordHash").lean();
    assert.match(stored.passwordHash, /^\$2[aby]\$/);
    assert.notEqual(stored.passwordHash, creds.password);
  });

  it("concurrent sign-ups with one email produce exactly one account and no 500s", async () => {
    const email = "race@example.com";
    const results = await Promise.all(Array.from({ length: 8 }, () => post("/auth/register", { ...creds, email })));
    const statuses = results.map((r) => r.status).sort();

    assert.equal(statuses.filter((s) => s === 201).length, 1, statuses.join(","));
    assert.equal(statuses.filter((s) => s === 409).length, 7, statuses.join(","));
    assert.equal(await User.countDocuments({ email }), 1);
  });

  it("disabling an account blocks its existing token and its login immediately", async () => {
    const { data } = await (await post("/auth/login", { email: creds.email, password: creds.password })).json();
    assert.equal((await me(data.accessToken)).status, 200);

    await User.updateOne({ email: creds.email }, { status: "disabled" });

    const blocked = await me(data.accessToken);
    assert.equal(blocked.status, 401);
    assert.equal((await blocked.json()).error.code, "ACCOUNT_UNAVAILABLE");
    assert.equal((await post("/auth/login", { email: creds.email, password: creds.password })).status, 401);
  });

  it("a token whose user no longer exists is rejected", async () => {
    const { data } = await (await post("/auth/register", { ...creds, email: "gone@example.com" })).json();
    await User.deleteOne({ email: "gone@example.com" });
    assert.equal((await me(data.accessToken)).status, 401);
  });

  it("NoSQL-injection style login payloads are rejected as invalid credentials", async () => {
    const res = await post("/auth/login", { email: { $gt: "" }, password: { $gt: "" } });
    assert.equal(res.status, 401);
  });

  it("deletes an account only after password confirmation and revokes its access token", async () => {
    const registration = await post("/auth/register", {
      ...creds,
      email: "delete@example.com"
    });
    const { data } = await registration.json();

    const rejected = await remove("/auth/account", data.accessToken, { password: "wrong-password-1" });
    assert.equal(rejected.status, 401);
    assert.ok(await User.findById(data.user.id));

    const deleted = await remove("/auth/account", data.accessToken, { password: creds.password });
    assert.equal(deleted.status, 200);
    assert.deepEqual((await deleted.json()).data, { deleted: true });
    assert.equal(await User.findById(data.user.id), null);
    assert.equal((await me(data.accessToken)).status, 401);
  });
});
