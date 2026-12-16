import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../../src/app.js";

test("root serves the browser chat application", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    if (html.includes('id="root"')) {
      assert.match(html, /<title>DreamLine AI<\/title>/);
      const script = /src="([^"]+\.js)"/.exec(html)?.[1];
      assert.ok(script, "React entry bundle is linked from the built page");
      const assetResponse = await fetch(new URL(script, response.url));
      assert.equal(assetResponse.status, 200);
      assert.match(assetResponse.headers.get("content-type"), /javascript/);
    } else {
      assert.match(html, /What’s on your mind\?/);
      assert.match(html, /src="\/app\.js"/);
      assert.match(html, /id="share-location"/);
      assert.match(html, /A 'Where am I\?' reply includes and saves coordinates/);
      assert.match(html, /id="weather-button"/);
      assert.match(html, /id="nearby-button"/);
      assert.match(html, /id="nearby-category"/);
      assert.match(html, /id="project-upload-button"/);
      assert.match(html, /id="database-status"/);
      assert.match(html, /Checking MongoDB availability/);
      assert.match(html, /code is never run/);
      assert.match(html, /id="activity-list"/);
      assert.match(html, /id="research-button"/);
      assert.match(html, /id="activity-dialog"/);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("health endpoint reports the API as alive", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/health`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.data.status, "alive");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("CORS exposes project audit result headers to the configured frontend", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/health`, {
      headers: { Origin: "http://localhost:5173" }
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.equal(
      response.headers.get("access-control-expose-headers"),
      "X-Project-Files-Reviewed,X-Project-Files-Changed,X-Project-Findings,X-Project-Files-Skipped"
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unknown endpoint returns a consistent 404 response", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/does-not-exist`);
    const body = await response.json();

    assert.equal(response.status, 404);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "ROUTE_NOT_FOUND");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("AI generation endpoint requires authentication", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/ai/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] })
    });
    const body = await response.json();

    assert.equal(response.status, 401);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "AUTH_REQUIRED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("conversation endpoints require authentication", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/conversations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });

    test("password changes and account deletion require authentication", async () => {
      const app = createApp();
      const server = app.listen(0);

      try {
        const base = `http://127.0.0.1:${server.address().port}/api/v1/auth`;
        const passwordResponse = await fetch(`${base}/password`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ currentPassword: "old-password", newPassword: "new-password" })
        });
        const deleteResponse = await fetch(`${base}/account`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: "old-password" })
        });
        assert.equal(passwordResponse.status, 401);
        assert.equal((await passwordResponse.json()).error.code, "AUTH_REQUIRED");
        assert.equal(deleteResponse.status, 401);
        assert.equal((await deleteResponse.json()).error.code, "AUTH_REQUIRED");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
    const body = await response.json();

    assert.equal(response.status, 401);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "AUTH_REQUIRED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("activity, research, and location endpoints require authentication", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const activityResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/activities`);
    const researchResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/research/status`);
    const locationResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/location/weather`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ latitude: 0, longitude: 0 })
    });
    const nearbyResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/location/nearby`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ latitude: 0, longitude: 0, category: "food" })
    });

    assert.equal(activityResponse.status, 401);
    assert.equal((await activityResponse.json()).error.code, "AUTH_REQUIRED");
    assert.equal(researchResponse.status, 401);
    assert.equal((await researchResponse.json()).error.code, "AUTH_REQUIRED");
    assert.equal(locationResponse.status, 401);
    assert.equal((await locationResponse.json()).error.code, "AUTH_REQUIRED");
    assert.equal(nearbyResponse.status, 401);
    assert.equal((await nearbyResponse.json()).error.code, "AUTH_REQUIRED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("malformed JSON returns 400 INVALID_JSON, not an internal error", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad"
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.equal(body.error.code, "INVALID_JSON");
    assert.doesNotMatch(JSON.stringify(body), /Unexpected token|position \d+/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("oversized body returns 413 PAYLOAD_TOO_LARGE", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@b.co", password: "x".repeat(2 * 1024 * 1024) })
    });
    const body = await response.json();

    assert.equal(response.status, 413);
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("404 message does not echo the query string; responses carry a request id and security headers", async () => {
  const app = createApp();
  const server = app.listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/nope?token=supersecret`);
    const body = await response.json();

    assert.equal(response.status, 404);
    assert.doesNotMatch(JSON.stringify(body), /supersecret/);
    assert.ok(response.headers.get("x-request-id"));
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(response.headers.get("permissions-policy"), /microphone=\(self\)/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("readiness reports 503 not_ready when the database is not connected", async () => {
  const server = createApp().listen(0);

  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/health/ready`);
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.data.status, "not_ready");
    assert.equal(body.data.dependencies.mongodb, "disconnected");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
