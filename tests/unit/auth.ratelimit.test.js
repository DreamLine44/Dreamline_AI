import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";

// Set before app.js (and therefore env.js) is loaded.
process.env.AUTH_LOGIN_MAX = "3";      // failed logins per IP + email
process.env.AUTH_LOGIN_IP_MAX = "8";   // failed logins per IP, any email

const { createApp } = await import("../../src/app.js");

// A malformed email fails validation instantly (401) without touching the database,
// which keeps this test independent of MongoDB. Each distinct string is its own "account" bucket.
const emailFor = (n) => `not-an-email-${n}`;

test("login throttling is per account first, then per IP, and uses the standard error envelope", async () => {
  const server = createApp().listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api/v1/auth/login`;
  const attempt = (email) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "wrong-password-1" })
  });

  try {
    // Account A: three failures allowed, the fourth is throttled.
    for (let i = 0; i < 3; i += 1) assert.equal((await attempt(emailFor("A"))).status, 401);
    const blocked = await attempt(emailFor("A"));
    const body = await blocked.json();
    assert.equal(blocked.status, 429);
    assert.deepEqual([body.success, body.error.code], [false, "RATE_LIMITED"]);
    assert.ok(blocked.headers.get("ratelimit") || blocked.headers.get("ratelimit-policy"));

    // Account B from the SAME IP is not affected by A's lockout (shared-IP users don't block each other).
    for (let i = 0; i < 3; i += 1) assert.equal((await attempt(emailFor("B"))).status, 401);

    // The IP has now made 7 failed attempts; the 8th is still allowed...
    assert.equal((await attempt(emailFor("C"))).status, 401);
    // ...and the 9th is stopped by the per-IP ceiling even though account C's own bucket is nearly empty.
    assert.equal((await attempt(emailFor("C"))).status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
