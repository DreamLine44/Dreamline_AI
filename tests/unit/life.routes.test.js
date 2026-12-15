import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createLifeRouter } from "../../src/api/routes/life.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

class FakeLifeMemoryStore {
  rows = [];
  sequence = 0;

  async list({ userId, limit, before }) {
    return this.rows
      .filter((memory) => memory.userId === userId && (!before || memory._id < before))
      .sort((left, right) => right._id.localeCompare(left._id))
      .slice(0, limit);
  }

  async create({ userId, ...fields }) {
    const now = new Date();
    const memory = {
      _id: String(++this.sequence).padStart(24, "0"),
      userId,
      ...fields,
      createdAt: now,
      updatedAt: now
    };
    this.rows.push(memory);
    return memory;
  }

  async update({ userId, memoryId, changes }) {
    const memory = this.rows.find((row) => row.userId === userId && row._id === memoryId);
    if (!memory) return null;
    Object.assign(memory, changes, { updatedAt: new Date() });
    return memory;
  }

  async delete({ userId, memoryId }) {
    const index = this.rows.findIndex((row) => row.userId === userId && row._id === memoryId);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

async function withServer(store, run) {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/life", createLifeRouter({
    authenticate(req, res, next) {
      req.auth = { userId: req.headers["x-user-id"] ?? "user-1" };
      next();
    },
    resolveStore: () => store
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/v1/life/memories`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const request = (url, method, body, userId = "user-1") => fetch(url, {
  method,
  headers: { "content-type": "application/json", "x-user-id": userId },
  ...(body ? { body: JSON.stringify(body) } : {})
});

test("life memories support create, update, list and owner-scoped deletion", async () => {
  const store = new FakeLifeMemoryStore();
  await withServer(store, async (baseUrl) => {
    const createdResponse = await request(baseUrl, "POST", {
      title: "A long-term dream",
      content: "I want to open a community learning space.",
      category: "dream",
      occurredAt: "2026-03-15",
      tags: ["community", "learning"]
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json()).data.memory;
    assert.equal(created.category, "dream");
    assert.equal(created.occurredAt, "2026-03-15");

    const forbiddenUpdate = await request(`${baseUrl}/${created.id}`, "PATCH", { title: "Changed" }, "other-user");
    assert.equal(forbiddenUpdate.status, 404);
    const updated = await request(`${baseUrl}/${created.id}`, "PATCH", { category: "goal" });
    assert.equal((await updated.json()).data.memory.category, "goal");

    const listed = await request(baseUrl, "GET");
    assert.equal((await listed.json()).data.memories.length, 1);
    const forbiddenDelete = await request(`${baseUrl}/${created.id}`, "DELETE", null, "other-user");
    assert.equal(forbiddenDelete.status, 404);
    const deleted = await request(`${baseUrl}/${created.id}`, "DELETE");
    assert.deepEqual((await deleted.json()).data, { deleted: true });
  });
});

test("life memory input and pagination are strictly bounded", async () => {
  const store = new FakeLifeMemoryStore();
  await withServer(store, async (baseUrl) => {
    for (const body of [
      { title: "Note", content: "", category: "experience" },
      { title: "Note", content: "Text", category: "unknown" },
      { title: "Note", content: "Text", category: "experience", occurredAt: "2026-02-30" },
      { title: "Note", content: "Text", category: "experience", extra: true },
      { title: "Note", content: "Text", category: "experience", tags: Array(9).fill("tag") }
    ]) {
      const response = await request(baseUrl, "POST", body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "INVALID_LIFE_MEMORY");
    }

    await request(baseUrl, "POST", { title: "One", content: "First", category: "experience" });
    await request(baseUrl, "POST", { title: "Two", content: "Second", category: "experience" });
    const firstPage = await request(`${baseUrl}?limit=1`, "GET");
    const firstData = (await firstPage.json()).data;
    assert.equal(firstData.memories.length, 1);
    assert.ok(firstData.nextBefore);
    const secondPage = await request(`${baseUrl}?limit=1&before=${firstData.nextBefore}`, "GET");
    assert.equal((await secondPage.json()).data.memories.length, 1);
    const invalidQuery = await request(`${baseUrl}?limit=101`, "GET");
    assert.equal(invalidQuery.status, 400);
    assert.equal((await invalidQuery.json()).error.code, "INVALID_LIFE_MEMORY_QUERY");
  });
});
