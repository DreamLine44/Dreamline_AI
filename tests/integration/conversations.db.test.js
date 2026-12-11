import { withMongoDatabase } from "../helpers/setupEnv.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createConversationRouter } from "../../src/api/routes/conversation.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

const uri = withMongoDatabase(process.env.MONGODB_TEST_URI, "dreamline_conversations_test");
const skip = !uri ? "MONGODB_TEST_URI or MONGODB_URI not set" : false;

describe("conversations against a real MongoDB", { skip }, () => {
  let mongoose, Conversation, ConversationMessage, userId, server, base;

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    ({ Conversation } = await import("../../src/database/models/Conversation.js"));
    ({ ConversationMessage } = await import("../../src/database/models/ConversationMessage.js"));
    await Promise.all([Conversation.syncIndexes(), ConversationMessage.syncIndexes()]);
    userId = new mongoose.Types.ObjectId();

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.id = "conversation-db-test";
      next();
    });
    app.use("/api/v1/conversations", createConversationRouter({
      authenticate(req, res, next) {
        req.auth = { userId: req.headers["x-user-id"] ?? String(userId) };
        next();
      },
      resolveAi: () => ({
        async generate() {
          return { text: "Stored response", model: { ref: "fake:model" } };
        }
      })
    }));
    app.use(createErrorHandler({ isProduction: true }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1/conversations`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (userId) {
      await Promise.all([
        ConversationMessage?.deleteMany({ userId }),
        Conversation?.deleteMany({ userId })
      ]);
    }
    await mongoose?.disconnect();
  });

  it("persists an owned conversation and both sides of an AI turn", async () => {
    const created = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(created.status, 201);
    const { conversation } = (await created.json()).data;

    const turn = await fetch(`${base}/${conversation.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Remember this" })
    });
    assert.equal(turn.status, 200, JSON.stringify(await turn.clone().json()));
    assert.equal((await turn.json()).data.assistantMessage.content, "Stored response");

    const stored = await Conversation.findById(conversation.id).lean();
    const messages = await ConversationMessage.find({ conversationId: conversation.id })
      .sort({ sequence: 1 })
      .lean();
    assert.equal(String(stored.userId), String(userId));
    assert.equal(stored.messageCount, 2);
    assert.deepEqual(messages.map((message) => [message.role, message.content]), [
      ["user", "Remember this"],
      ["assistant", "Stored response"]
    ]);

    const updatedUser = await fetch(`${base}/${conversation.id}/messages/${messages[0]._id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Remember the corrected note" })
    });
    assert.equal(updatedUser.status, 200);
    assert.equal((await updatedUser.json()).data.message.content, "Remember the corrected note");

    const deletedAssistant = await fetch(`${base}/${conversation.id}/messages/${messages[1]._id}`, { method: "DELETE" });
    assert.equal(deletedAssistant.status, 200);
    const nextTurn = await fetch(`${base}/${conversation.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "A later message" })
    });
    assert.equal(nextTurn.status, 200);
    const remaining = await ConversationMessage.find({ conversationId: conversation.id })
      .sort({ sequence: 1 })
      .lean();
    assert.deepEqual(remaining.map((message) => message.sequence), [1, 3, 4]);
    assert.equal((await Conversation.findById(conversation.id).lean()).messageCount, 3);

    const pinnedArchived = await fetch(`${base}/${conversation.id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinned: true, archived: true })
    });
    assert.equal(pinnedArchived.status, 200);
    const archivedSearch = await fetch(`${base}/search?q=corrected&archived=true`);
    const searchBody = await archivedSearch.json();
    assert.equal(searchBody.data.results[0].conversation.id, conversation.id);
    assert.equal(searchBody.data.results[0].message.content, "Remember the corrected note");
    const activeList = await (await fetch(`${base}?limit=10`)).json();
    assert.equal(activeList.data.conversations.some((item) => item.id === conversation.id), false);
    const archivedList = await (await fetch(`${base}?limit=10&archived=true`)).json();
    assert.equal(archivedList.data.conversations[0].pinned, true);

    const restored = await fetch(`${base}/${conversation.id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: false })
    });
    assert.equal((await restored.json()).data.conversation.archived, false);

    const otherOwner = await fetch(`${base}/${conversation.id}`, {
      headers: { "x-user-id": new mongoose.Types.ObjectId().toString() }
    });
    assert.equal(otherOwner.status, 404);
  });
});
