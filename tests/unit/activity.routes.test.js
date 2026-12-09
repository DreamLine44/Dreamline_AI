import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createActivityRouter } from "../../src/api/routes/activity.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

class FakeActivityStore {
  rows = [];
  sequence = 0;

  async list({ userId }) {
    return this.rows.filter((activity) => activity.userId === userId);
  }

  async create({ userId, title, notes, status }) {
    const now = new Date();
    const activity = {
      id: String(++this.sequence),
      userId,
      title,
      notes,
      status,
      createdAt: now,
      updatedAt: now
    };
    this.rows.push(activity);
    return activity;
  }

  async update({ userId, activityId, changes }) {
    const activity = this.rows.find((row) => row.userId === userId && row.id === activityId);
    if (!activity) return null;
    Object.assign(activity, changes, { updatedAt: new Date() });
    return activity;
  }

  async delete({ userId, activityId }) {
    const index = this.rows.findIndex((row) => row.userId === userId && row.id === activityId);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

async function withServer(store, run) {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/activities", createActivityRouter({
    authenticate(req, res, next) {
      req.auth = { userId: req.headers["x-user-id"] ?? "user-1" };
      next();
    },
    resolveStore: () => store
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/v1/activities`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const request = (url, method, body, userId = "user-1") => fetch(url, {
  method,
  headers: { "content-type": "application/json", "x-user-id": userId },
  ...(body ? { body: JSON.stringify(body) } : {})
});

test("activities can be created, updated, listed, and deleted only by their owner", async () => {
  const store = new FakeActivityStore();
  await withServer(store, async (baseUrl) => {
    const createdResponse = await request(baseUrl, "POST", {
      title: "Learn web development",
      notes: "Study a little each evening"
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json()).data.activity;
    assert.equal(created.status, "planned");

    const hidden = await request(`${baseUrl}/${created.id}`, "PATCH", { status: "completed" }, "other-user");
    assert.equal(hidden.status, 404);

    const updated = await request(`${baseUrl}/${created.id}`, "PATCH", { status: "in_progress" });
    assert.equal((await updated.json()).data.activity.status, "in_progress");

    const listed = await request(baseUrl, "GET");
    assert.equal((await listed.json()).data.activities.length, 1);

    const deleted = await request(`${baseUrl}/${created.id}`, "DELETE");
    assert.deepEqual((await deleted.json()).data, { deleted: true });
  });
});

test("invalid activity fields are rejected", async () => {
  const store = new FakeActivityStore();
  await withServer(store, async (baseUrl) => {
    const response = await request(baseUrl, "POST", { title: "Task", status: "unknown" });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_ACTIVITY");
    assert.equal(store.rows.length, 0);
  });
});
