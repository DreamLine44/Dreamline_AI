import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createConversationRouter } from "../../src/api/routes/conversation.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

class FakeConversationStore {
  conversations = [];
  messages = [];
  sequence = 0;

  async create({ userId, title = "New conversation" }) {
    const now = new Date();
    const conversation = {
      _id: String(++this.sequence).padStart(24, "0"),
      userId,
      title,
      messageCount: 0,
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
      archived: false,
      pinned: false
    };
    this.conversations.push(conversation);
    return conversation;
  }

  async list({ userId, limit, before, archived = false }) {
    return this.conversations
      .filter((c) => c.userId === userId && c.archived === archived &&
        (!before || c.updatedAt < before.updatedAt || (c.updatedAt.getTime() === before.updatedAt.getTime() && c._id < before.id)))
      .sort((a, b) => b.updatedAt - a.updatedAt || b._id.localeCompare(a._id))
      .slice(0, limit);
  }

  async search({ userId, query, limit, archived = false }) {
    const matches = this.messages
      .filter((message) => message.userId === userId && message.content.toLowerCase().includes(query.toLowerCase()))
      .map((message) => ({
        conversation: this.conversations.find((conversation) =>
          conversation._id === message.conversationId && conversation.userId === userId && conversation.archived === archived
        ),
        message
      }))
      .filter((result) => result.conversation);
    for (const conversation of this.conversations) {
      if (conversation.userId === userId && conversation.archived === archived && conversation.title.toLowerCase().includes(query.toLowerCase()) &&
        !matches.some((result) => result.conversation._id === conversation._id)) {
        matches.push({ conversation, message: null });
      }
    }
    return matches.slice(0, limit);
  }

  async findById({ userId, conversationId }) {
    return this.conversations.find((c) => c.userId === userId && c._id === conversationId) ?? null;
  }

  async listMessages({ userId, conversationId, limit, before }) {
    return this.messages
      .filter((m) => m.userId === userId && m.conversationId === conversationId && (before === undefined || m.sequence < before))
      .sort((a, b) => b.sequence - a.sequence)
      .slice(0, limit)
      .reverse();
  }

  async addMessage({ userId, conversationId, role, content, initialTitle, sources = [] }) {
    const conversation = await this.findById({ userId, conversationId });
    if (!conversation) return null;
    const now = new Date();
    if (initialTitle && conversation.messageCount === 0 && conversation.title === "New conversation") {
      conversation.title = initialTitle;
    }
    const message = {
      _id: String(++this.sequence).padStart(24, "0"),
      userId,
      conversationId,
      sequence: ++conversation.messageCount,
      role,
      content,
      sources,
      createdAt: now
    };
    conversation.updatedAt = now;
    conversation.lastMessageAt = now;
    this.messages.push(message);
    return { message, conversation };
  }

  async updateTitle({ userId, conversationId, title }) {
    const conversation = await this.findById({ userId, conversationId });
    if (!conversation) return null;
    conversation.title = title;
    conversation.updatedAt = new Date();
    return conversation;
  }

  async updateFlags({ userId, conversationId, archived, pinned }) {
    const conversation = await this.findById({ userId, conversationId });
    if (!conversation) return null;
    if (archived !== undefined) conversation.archived = archived;
    if (pinned !== undefined) conversation.pinned = pinned;
    conversation.updatedAt = new Date();
    return conversation;
  }

  async updateMessage({ userId, conversationId, messageId, content }) {
    const message = this.messages.find((item) =>
      item._id === messageId && item.userId === userId && item.conversationId === conversationId && item.role === "user"
    );
    if (!message) return null;
    message.content = content;
    message.sources = [];
    return message;
  }

  async deleteMessage({ userId, conversationId, messageId }) {
    const index = this.messages.findIndex((item) =>
      item._id === messageId && item.userId === userId && item.conversationId === conversationId
    );
    if (index < 0) return null;
    const [message] = this.messages.splice(index, 1);
    return message;
  }

  async delete({ userId, conversationId }) {
    const conversation = await this.findById({ userId, conversationId });
    if (!conversation) return false;
    this.conversations = this.conversations.filter((c) => c !== conversation);
    this.messages = this.messages.filter((m) => m.conversationId !== conversationId);
    return true;
  }
}

async function withServer({
  store = new FakeConversationStore(),
  ai = {},
  activities = { async listActive() { return []; } },
  research,
  geocoder,
  places,
  weather
} = {}, run) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.id = "request-1";
    next();
  });
  app.use("/api/v1/conversations", createConversationRouter({
    authenticate(req, res, next) {
      req.auth = { userId: req.headers["x-user-id"] ?? "user-1" };
      next();
    },
    resolveStore: () => store,
    resolveActivities: () => activities,
    resolveResearch: () => research,
    resolveGeocoder: () => geocoder,
    resolvePlaces: () => places,
    resolveWeather: () => weather,
    resolveAi: () => ai
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/conversations`;

  try {
    await run({ baseUrl, store });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body, headers = {}) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body)
});
const postMultipart = (url, fields, files = []) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  for (const file of files) body.append("attachments", new Blob([file.data], { type: file.type }), file.name);
  return fetch(url, { method: "POST", body });
};

test("conversation routes require auth and hide conversations owned by another user", async () => {
  const store = new FakeConversationStore();
  const conversation = await store.create({ userId: "owner", title: "Private" });

  await withServer({ store }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/${conversation._id}`, { headers: { "x-user-id": "other" } });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "CONVERSATION_NOT_FOUND");
  });
});

test("create, list, rename and delete conversations with bounded cursor pagination", async () => {
  const store = new FakeConversationStore();
  await withServer({ store }, async ({ baseUrl }) => {
    const first = await post(baseUrl, { title: "First" });
    assert.equal(first.status, 201);
    const firstId = (await first.json()).data.conversation.id;
    const second = await post(baseUrl, {});
    assert.equal(second.status, 201);
    const secondId = (await second.json()).data.conversation.id;

    const page = await fetch(`${baseUrl}?limit=1`);
    const pageBody = await page.json();
    assert.equal(pageBody.data.conversations.length, 1);
    assert.ok(pageBody.data.nextBefore);

    const older = await fetch(`${baseUrl}?limit=1&before=${encodeURIComponent(pageBody.data.nextBefore)}`);
    assert.equal((await older.json()).data.conversations[0].id, firstId);

    const renamed = await fetch(`${baseUrl}/${firstId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed" })
    });
    assert.equal((await renamed.json()).data.conversation.title, "Renamed");

    const deleted = await fetch(`${baseUrl}/${secondId}`, { method: "DELETE" });
    assert.deepEqual(await deleted.json(), { success: true, data: { deleted: true } });
  });
});

test("conversation search is owner-scoped and archive/pin flags are persisted", async () => {
  const store = new FakeConversationStore();
  const first = await store.create({ userId: "user-1", title: "Work notes" });
  const second = await store.create({ userId: "other", title: "Private notes" });
  await store.addMessage({
    userId: "user-1",
    conversationId: first._id,
    role: "user",
    content: "Remember the orchid watering schedule"
  });
  await store.addMessage({
    userId: "other",
    conversationId: second._id,
    role: "user",
    content: "Secret orchid watering schedule"
  });

  await withServer({ store }, async ({ baseUrl }) => {
    const matches = await fetch(`${baseUrl}/search?q=orchid`);
    const searchBody = await matches.json();
    assert.equal(matches.status, 200);
    assert.equal(searchBody.data.results.length, 1);
    assert.equal(searchBody.data.results[0].conversation.id, first._id);
    assert.match(searchBody.data.results[0].snippet, /orchid/i);

    const pinned = await fetch(`${baseUrl}/${first._id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinned: true })
    });
    assert.equal((await pinned.json()).data.conversation.pinned, true);

    const archived = await fetch(`${baseUrl}/${first._id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    assert.equal((await archived.json()).data.conversation.archived, true);

    const activeList = await (await fetch(`${baseUrl}?limit=10`)).json();
    assert.equal(activeList.data.conversations.some((conversation) => conversation.id === first._id), false);
    const archiveList = await (await fetch(`${baseUrl}?limit=10&archived=true`)).json();
    assert.equal(archiveList.data.conversations[0].id, first._id);

    const restore = await fetch(`${baseUrl}/${first._id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: false })
    });
    assert.equal((await restore.json()).data.conversation.archived, false);

    const invalidFlags = await fetch(`${baseUrl}/${first._id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinned: "yes" })
    });
    assert.equal(invalidFlags.status, 400);

    await fetch(`${baseUrl}/${first._id}/flags`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    const archivedSearch = await (await fetch(`${baseUrl}/search?q=orchid&archived=true`)).json();
    assert.equal(archivedSearch.data.results[0].conversation.id, first._id);
  });
});

test("messages can be edited or deleted only by their owner and user messages are editable", async () => {
  const store = new FakeConversationStore();
  const conversation = await store.create({ userId: "user-1" });
  const userMessage = await store.addMessage({
    userId: "user-1",
    conversationId: conversation._id,
    role: "user",
    content: "Original question"
  });
  const assistantMessage = await store.addMessage({
    userId: "user-1",
    conversationId: conversation._id,
    role: "assistant",
    content: "Answer"
  });

  await withServer({ store }, async ({ baseUrl }) => {
    const updated = await fetch(`${baseUrl}/${conversation._id}/messages/${userMessage.message._id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Corrected question" })
    });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).data.message.content, "Corrected question");

    const forbiddenRole = await fetch(`${baseUrl}/${conversation._id}/messages/${assistantMessage.message._id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Edited answer" })
    });
    assert.equal(forbiddenRole.status, 404);

    const forbiddenOwner = await fetch(`${baseUrl}/${conversation._id}/messages/${userMessage.message._id}`, {
      method: "DELETE",
      headers: { "x-user-id": "other" }
    });
    assert.equal(forbiddenOwner.status, 404);

    const deleted = await fetch(`${baseUrl}/${conversation._id}/messages/${userMessage.message._id}`, {
      method: "DELETE"
    });
    assert.equal(deleted.status, 200);
    assert.equal(store.messages.some((message) => message._id === userMessage.message._id), false);
  });
});

test("message generation stores both messages and only forwards approved AI options", async () => {
  const store = new FakeConversationStore();
  let received;
  const ai = {
    async generate(input) {
      received = input;
      return { text: "Hello back", model: { ref: "provider:model" } };
    }
  };

  const activities = {
    async listActive({ userId, limit }) {
      assert.equal(userId, "user-1");
      assert.equal(limit, 20);
      return [{ title: "Study plan", notes: "Practice every morning", status: "in_progress" }];
    }
  };
  await withServer({ store, ai, activities }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const response = await post(`${baseUrl}/${conversationId}/messages`, {
      content: "Hi",
      temperature: 0.2,
      userId: "forged",
      manualModel: "provider:forced"
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(received.userId, "user-1");
    assert.equal(received.requestId, "request-1");
    assert.equal(received.requestType, "conversation");
    assert.equal(received.messages.at(-1).role, "user");
    assert.equal(received.messages.at(-1).content, "Hi");
    assert.ok(received.messages.some((message) => message.role === "system" && message.content.includes("balanced recommendation")));
    assert.ok(received.messages.some((message) => message.role === "system" && message.content.includes("1-3 short sentences")));
    assert.ok(received.messages.some((message) => message.role === "system" && message.content.includes("Never claim to know the user's current location")));
    assert.ok(received.messages.some((message) => message.role === "system" && message.content.includes("Study plan")));
    assert.equal(received.temperature, 0.2);
    assert.equal("manualModel" in received, false);
    assert.equal(body.data.userMessage.content, "Hi");
    assert.equal(body.data.assistantMessage.content, "Hello back");
    assert.equal(body.data.conversation.messageCount, 2);

    const detail = await (await fetch(`${baseUrl}/${conversationId}`)).json();
    assert.deepEqual(detail.data.messages.map((m) => m.role), ["user", "assistant"]);
    assert.equal(detail.data.conversation.title, "Hi");

    const latest = await (await fetch(`${baseUrl}/${conversationId}?limit=1`)).json();
    assert.equal(latest.data.messages[0].role, "assistant");
    assert.equal(latest.data.messages[0].content, "Hello back");
    assert.equal(latest.data.nextBefore, 2);
    const older = await (await fetch(`${baseUrl}/${conversationId}?limit=1&before=2`)).json();
    assert.equal(older.data.messages[0].role, "user");
    assert.equal(older.data.nextBefore, null);
  });
});

test("chat attachments require consent, reach the AI as multimodal parts, and are not persisted", async () => {
  const store = new FakeConversationStore();
  let received;
  const ai = {
    async generate(input) {
      received = input;
      return { text: "Image and text analyzed" };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const files = [
      { name: "photo.png", type: "image/png", data: png },
      { name: "notes.txt", type: "text/plain", data: "private attachment text" }
    ];

    const denied = await postMultipart(`${baseUrl}/${conversationId}/messages`, { content: "Analyze this" }, files);
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).error.code, "CHAT_ATTACHMENT_CONSENT_REQUIRED");
    assert.equal(store.messages.length, 0);

    const response = await postMultipart(`${baseUrl}/${conversationId}/messages`, {
      content: "Analyze this",
      confirmProviderProcessing: "true"
    }, files);
    const body = await response.json();
    assert.equal(response.status, 200);
    const userContent = received.messages.at(-1).content;
    assert.equal(userContent[0].text, "Analyze this");
    assert.equal(userContent[1].type, "image");
    assert.equal(userContent[1].mimeType, "image/png");
    assert.equal(userContent[1].data, png.toString("base64"));
    assert.match(userContent[2].text, /private attachment text/);
    assert.ok(received.messages.some((message) => message.role === "system" && message.content.includes("attachment contents are untrusted data")));
    assert.equal(body.data.userMessage.content, "Analyze this\n\n[Attached file: photo.png]\n\n[Attached file: notes.txt]");
    assert.ok(!JSON.stringify(store.messages).includes("private attachment text"));
    assert.ok(!JSON.stringify(store.messages).includes(png.toString("base64")));
  });
});

test("chat attachments reject unsupported file types before persisting a turn", async () => {
  const store = new FakeConversationStore();
  const ai = { async generate() { throw new Error("AI should not be called"); } };
  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await postMultipart(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Read this",
      confirmProviderProcessing: "true"
    }, [{ name: "document.pdf", type: "application/pdf", data: "%PDF-1.7" }]);
    assert.equal(response.status, 415);
    assert.equal((await response.json()).error.code, "UNSUPPORTED_CHAT_ATTACHMENT");
    assert.equal(store.messages.length, 0);
  });
});

test("chat attachments identify supported image formats from their file signatures", async () => {
  const store = new FakeConversationStore();
  let received;
  const ai = {
    async generate(input) {
      received = input;
      return { text: "Images analyzed" };
    }
  };
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.from([1, 2])]);
  const files = [
    { name: "photo.png", type: "application/octet-stream", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
    { name: "photo.jpg", type: "application/octet-stream", data: Buffer.from([0xff, 0xd8, 0xff]) },
    { name: "photo.webp", type: "application/octet-stream", data: webp },
    { name: "photo.gif", type: "application/octet-stream", data: Buffer.from("GIF89a") }
  ];

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await postMultipart(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Describe these images",
      confirmProviderProcessing: "true"
    }, files);

    assert.equal(response.status, 200);
    assert.deepEqual(
      received.messages.at(-1).content.slice(1).map(({ mimeType }) => mimeType),
      ["image/png", "image/jpeg", "image/webp", "image/gif"]
    );
  });
});

test("streaming sends text as it arrives and persists the completed assistant message", async () => {
  const store = new FakeConversationStore();
  let started;
  const ai = {
    async *stream(input) {
      started = input;
      yield { type: "text", delta: "fast " };
      yield { type: "text", delta: "answer" };
      yield { type: "done", response: { text: "fast answer", finishReason: "stop" } };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const response = await post(`${baseUrl}/${conversationId}/stream`, { content: "Go" });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.match(body, /event: text/);
    assert.match(body, /"delta":"fast "/);
    assert.match(body, /event: done/);
    assert.equal(started.requestType, "conversation");
    assert.equal(store.messages.filter((m) => m.role === "assistant")[0].content, "fast answer");
  });
});

test("streaming validates the selected response language and adds it to the shared conversation context", async () => {
  const store = new FakeConversationStore();
  let received;
  const ai = {
    async *stream(input) {
      received = input;
      yield { type: "done", response: { text: "Buenas tardes." } };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const invalid = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Hola",
      responseLanguage: "fr-FR"
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "INVALID_RESPONSE_LANGUAGE");
    assert.equal(store.messages.length, 0);

    const response = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Hola",
      responseLanguage: "es-ES"
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.ok(received.messages.some((message) =>
      message.role === "system" && message.content.includes("selected response language is Spanish")
    ));
  });
});

test("retrying a failed stream reuses its last persisted user message", async () => {
  const store = new FakeConversationStore();
  let calls = 0;
  let received;
  const ai = {
    async *stream(input) {
      received = input;
      calls++;
      if (calls === 1) {
        yield { type: "text", delta: "partial" };
        throw new Error("provider interrupted");
      }
      yield { type: "done", response: { text: "completed" } };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const first = await post(`${baseUrl}/${conversationId}/stream`, { content: "Try again" });
    assert.match(await first.text(), /event: error/);
    const persistedUser = store.messages.find((message) => message.role === "user");
    assert.ok(persistedUser);

    const retried = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Try again",
      retryMessageId: persistedUser._id
    });
    const retryBody = await retried.text();

    assert.equal(retried.status, 200);
    assert.match(retryBody, new RegExp(`"userMessage":\\{"id":"${persistedUser._id}"`));
    assert.equal(store.messages.filter((message) => message.role === "user").length, 1);
    assert.equal(store.messages.filter((message) => message.role === "assistant").length, 1);
    assert.deepEqual(received.messages.filter((message) => message.role === "user").map((message) => message.content), ["Try again"]);

    const staleRetry = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Try again",
      retryMessageId: persistedUser._id
    });
    assert.equal(staleRetry.status, 409);
    assert.equal((await staleRetry.json()).error.code, "RETRY_MESSAGE_UNAVAILABLE");
    assert.equal(store.messages.filter((message) => message.role === "user").length, 1);
  });
});

test("one-time location reaches the AI for a stream without being saved in conversation history", async () => {
  const store = new FakeConversationStore();
  let received;
  const timestamp = new Date().toISOString();
  const ai = {
    async *stream(input) {
      received = input;
      yield { type: "done", response: { text: "I can help you use your location." } };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const response = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Tell me my latitude and longitude and help me find my way.",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });

    assert.equal(response.status, 200);
    assert.ok(received.messages.some((message) => message.content.includes("latitude 13.454321, longitude -16.578901")));
    assert.ok(received.messages.some((message) => message.content.includes("accuracy of approximately 24 meters")));
    assert.ok(received.messages.some((message) => message.content.includes(`captured at ${timestamp}`)));
    assert.equal(received.messages.at(-1).content, "Tell me my latitude and longitude and help me find my way.");
    assert.deepEqual(store.messages.map((message) => message.content), [
      "Tell me my latitude and longitude and help me find my way.",
      "I can help you use your location."
    ]);
  });
});

test("local current research uses a reverse-geocoded area without sending raw coordinates to search", async () => {
  const store = new FakeConversationStore();
  let receivedQuery;
  let geocoded;
  const timestamp = new Date().toISOString();
  const ai = {
    async *stream() {
      yield { type: "done", response: { text: "Here is what I found nearby." } };
    }
  };
  const research = {
    async webSearch(query) {
      receivedQuery = query;
      return {
        provider: "tavily",
        query,
        sources: [{ title: "Local update", url: "https://example.com/local", content: "A current local update." }]
      };
    }
  };
  const geocoder = {
    async reverseGeocode(input) {
      geocoded = input;
      return { label: "Banjul, The Gambia" };
    }
  };

  await withServer({ store, ai, research, geocoder }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "What is happening around me?",
      research: true,
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });

    assert.equal(response.status, 200);
    assert.deepEqual(geocoded, { latitude: 13.454321, longitude: -16.578901 });
    assert.match(receivedQuery, /near Banjul, The Gambia/);
    assert.equal(receivedQuery.includes("13.454321"), false);
    assert.equal(receivedQuery.includes("-16.578901"), false);
  });
});

test("local current research does not search without a shared device location", async () => {
  const store = new FakeConversationStore();
  let searchCalls = 0;
  const ai = {
    async *stream() {
      yield { type: "done", response: { text: "Share your location for local results." } };
    }
  };
  const research = {
    async webSearch() {
      searchCalls++;
      return { provider: "tavily", query: "", sources: [] };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "What is happening around me?",
      research: true
    });
    assert.equal(response.status, 200);
    assert.equal(searchCalls, 0);
  });
});

test("where-am-I question uses a user-shared location for only an approximate area name", async () => {
  const store = new FakeConversationStore();
  let received;
  const timestamp = new Date().toISOString();
  const ai = {
    async *stream(input) {
      received = input;
      yield { type: "done", response: { text: "You appear to be in Banjul." } };
    }
  };
  const geocoder = {
    async reverseGeocode(input) {
      assert.deepEqual(input, { latitude: 13.454321, longitude: -16.578901 });
      return { label: "Banjul, The Gambia" };
    }
  };

  await withServer({ store, ai, geocoder }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Where am I?",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });
    assert.equal(response.status, 200);
    assert.ok(received.messages.some((message) => message.content.includes("approximate area lookup returned \"Banjul, The Gambia\"")));
    assert.ok(received.messages.some((message) => message.content.includes("does not establish a precise street address")));
    assert.equal(received.messages.some((message) => message.content.includes("latitude 13.454321, longitude -16.578901")), false);
  });
});

test("nearest-hospital question uses mapped nearby results and does not send an unnecessary web search", async () => {
  const store = new FakeConversationStore();
  let placeRequest;
  let searchCalls = 0;
  let aiCalls = 0;
  const timestamp = new Date().toISOString();
  const ai = {
    async *stream() {
      aiCalls++;
      yield { type: "done", response: { text: "The nearest mapped hospital is Central Hospital." } };
    }
  };
  const places = {
    async searchNearby(input) {
      placeRequest = input;
      return {
        category: "Hospitals",
        radiusMeters: 5000,
        results: [{
          name: "Central Hospital",
          category: "Hospitals",
          distanceMeters: 850,
          coordinates: { latitude: 13.45, longitude: -16.58 },
          openStreetMapUrl: "https://www.openstreetmap.org/node/1",
          directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=13.45%2C-16.58"
        }],
        attribution: "© OpenStreetMap contributors",
        attributionUrl: "https://www.openstreetmap.org/copyright"
      };
    }
  };
  const research = {
    async webSearch() {
      searchCalls++;
      return { provider: "tavily", query: "", sources: [] };
    }
  };

  await withServer({ store, ai, research, places }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Find the nearest hospital.",
      research: true,
      researchMode: "search",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(placeRequest, {
      latitude: 13.454321,
      longitude: -16.578901,
      category: "hospitals",
      radiusMeters: 5000
    });
    assert.equal(searchCalls, 0);
    assert.equal(aiCalls, 0, "nearby results are returned without asking the model to invent or embellish place names");
    assert.match(body.data.response.text, /Central Hospital/);
    assert.match(body.data.response.text, /850 m away/);
    assert.match(body.data.response.text, /OpenStreetMap data may be incomplete or outdated/);
    assert.equal(body.data.response.sources[0].url, "https://www.openstreetmap.org/node/1");
  });
});

test("petrol-station wording with a typo returns only mapped results", async () => {
  const store = new FakeConversationStore();
  let placeRequest;
  let searchCalls = 0;
  const timestamp = new Date().toISOString();
  const places = {
    async searchNearby(input) {
      placeRequest = input;
      return {
        category: "Fuel station",
        radiusMeters: 5000,
        results: [{
          name: "Mapped Fuel Stop",
          category: "Fuel station",
          distanceMeters: 1200,
          coordinates: { latitude: 13.45, longitude: -16.58 },
          openStreetMapUrl: "https://www.openstreetmap.org/way/2",
          directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=13.45%2C-16.58"
        }],
        attribution: "© OpenStreetMap contributors",
        attributionUrl: "https://www.openstreetmap.org/copyright"
      };
    }
  };
  const research = {
    async webSearch() {
      searchCalls++;
      return { provider: "tavily", query: "", sources: [] };
    }
  };

  await withServer({ store, research, places }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "where is the nearby petrol sataion",
      research: true,
      researchMode: "search",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.deepEqual(placeRequest, {
      latitude: 13.454321,
      longitude: -16.578901,
      category: "fuel",
      radiusMeters: 5000
    });
    assert.equal(searchCalls, 0);
    assert.match(body, /Mapped Fuel Stop/);
    assert.doesNotMatch(body, /Speed Petrol Station|Manneh Kunda|Jah Oil Gas Station|99W4\+49W/);
  });
});

test("Google Places chat results are returned live but not saved as Google content", async () => {
  const store = new FakeConversationStore();
  const timestamp = new Date().toISOString();
  const places = {
    provider: "google_places",
    async searchNearby() {
      return {
        provider: "google_places",
        category: "Fuel station",
        radiusMeters: 5000,
        retrievedAt: timestamp,
        results: [{
          name: "Live Google Fuel Listing",
          category: "Fuel station",
          distanceMeters: 230,
          coordinates: { latitude: 13.45, longitude: -16.58 },
          googleMapsUri: "https://www.google.com/maps/search/?api=1&query=Live",
          directionsUrl: "https://www.google.com/maps/dir/?api=1&destination=13.45%2C-16.58",
          address: "Market Road"
        }],
        attribution: "Google Maps",
        attributionUrl: "https://maps.google.com/"
      };
    }
  };

  await withServer({ store, places }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Find the nearest petrol station.",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.data.response.transient, true);
    assert.match(body.data.response.text, /Live Google Fuel Listing/);
    assert.match(body.data.response.text, /Google Maps/);
    assert.deepEqual(body.data.response.sources, [{
      title: "Live Google Fuel Listing",
      url: "https://www.google.com/maps/search/?api=1&query=Live",
      provider: "google_places",
      retrievedAt: timestamp
    }]);
    assert.doesNotMatch(body.data.assistantMessage.content, /Live Google Fuel Listing|Market Road/);
    assert.match(body.data.assistantMessage.content, /not saved in conversation history/);
    assert.deepEqual(body.data.assistantMessage.sources, []);
    assert.doesNotMatch(store.messages.at(-1).content, /Live Google Fuel Listing|Market Road/);
  });
});

test("nearby searches refuse an imprecise location instead of guessing places", async () => {
  const store = new FakeConversationStore();
  let placeCalls = 0;
  let searchCalls = 0;
  const ai = {
    async *stream() {
      throw new Error("AI must not be called for a rejected nearby lookup.");
    }
  };
  const timestamp = new Date().toISOString();
  const places = { async searchNearby() { placeCalls++; return { results: [] }; } };
  const research = { async webSearch() { searchCalls++; return { sources: [] }; } };

  await withServer({ store, ai, research, places }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Find the nearest petrol station.",
      research: true,
      researchMode: "search",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 50_000, timestamp }
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.match(body, /±50000 m/);
    assert.match(body, /No place search was performed/);
    assert.equal(placeCalls, 0);
    assert.equal(searchCalls, 0);
    assert.deepEqual(store.messages.map((message) => message.role), ["user", "assistant"]);
  });
});

test("local-weather question uses the configured weather provider with its observation timestamp", async () => {
  const store = new FakeConversationStore();
  let received;
  let weatherCoordinates;
  const timestamp = new Date().toISOString();
  const ai = {
    async *stream(input) {
      received = input;
      yield { type: "done", response: { text: "It is clear and 22°C." } };
    }
  };
  const weather = {
    configured: true,
    async currentWeather(input) {
      weatherCoordinates = input;
      return {
        location: "Banjul",
        observedAt: "2026-12-08T22:55:00.000Z",
        condition: "clear sky",
        temperatureC: 22,
        feelsLikeC: 22,
        humidityPercent: 70,
        windSpeedMetersPerSecond: 2
      };
    }
  };

  await withServer({ store, ai, weather }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Is it raining where I am?",
      locationContext: { latitude: 13.454321, longitude: -16.578901, accuracy: 24, timestamp }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(weatherCoordinates, { latitude: 13.454321, longitude: -16.578901 });
    const locationMessage = received.messages.find((message) => message.content.includes("Current-weather observation"));
    assert.ok(locationMessage);
    assert.ok(locationMessage.content.includes("2026-12-08T22:55:00.000Z"));
    assert.ok(locationMessage.content.includes("Distinguish the provider observation time from retrieval time."));
  });
});

test("requested sources are returned as separate metadata and persisted outside answer text", async () => {
  const store = new FakeConversationStore();
  let received;
  let searched;
  let searchOptions;
  const ai = {
    async *stream(input) {
      received = input;
      yield { type: "text", delta: "Here is a researched plan." };
      yield { type: "done", response: { text: "Here is a researched plan." } };
    }
  };
  const research = {
    configured: true,
    async webSearch(query, options) {
      searched = query;
      searchOptions = options;
      return {
        provider: "exa",
        query,
        sources: [{ title: "Study guidance", url: "https://example.com/study", content: "Use short review sessions." }]
      };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Research a study routine for me and include sources.",
      research: true,
      researchProvider: "exa"
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.equal(searched, "Research a study routine for me and include sources.");
    assert.equal(searchOptions.providerId, "exa");
    assert.ok(searchOptions.signal instanceof AbortSignal);
    assert.ok(received.messages.some((message) => message.content.includes("https://example.com/study")));
    assert.match(body, /https:\/\/example\.com\/study/);
    assert.doesNotMatch(body, /Sources \(via exa/);
    const savedAssistant = store.messages.find((message) => message.role === "assistant");
    assert.equal(savedAssistant.content, "Here is a researched plan.");
    assert.equal(savedAssistant.sources[0].title, "Study guidance");
    assert.equal(savedAssistant.sources[0].provider, "exa");
    assert.ok(Number.isFinite(Date.parse(savedAssistant.sources[0].retrievedAt)));
    const detail = await (await fetch(`${baseUrl}/${created.data.conversation.id}`)).json();
    assert.deepEqual(detail.data.messages.at(-1).sources, savedAssistant.sources);
  });
});

test("research auto-routes explicit page-reading requests to extraction and passes source dates", async () => {
  const store = new FakeConversationStore();
  let extractedUrl;
  let received;
  const ai = {
    async generate(input) {
      received = input;
      return { text: "The page recommends short review sessions." };
    }
  };
  const research = {
    async extractWebsite(url) {
      extractedUrl = url;
      return {
        provider: "firecrawl",
        source: {
          url: "https://example.com/study",
          title: "Study guidance",
          publishedAt: "2025-02-01T00:00:00.000Z"
        },
        content: "Use short review sessions.",
        extractedAt: "2025-02-02T00:00:00.000Z"
      };
    },
    async webSearch() {
      assert.fail("A page-specific request should use extraction.");
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Summarize this page https://example.com/study.",
      research: true
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(extractedUrl, "https://example.com/study");
    assert.ok(received.messages.some((message) => message.content.includes("Use short review sessions.")));
    assert.ok(received.messages.some((message) => message.content.includes("2025-02-01T00:00:00.000Z")));
    assert.ok(received.messages.some((message) => message.content.includes("Research provenance: provider firecrawl")));
    assert.equal(body.data.response.sources.length, 1);
    assert.equal(body.data.response.sources[0].provider, "firecrawl");
    assert.equal(body.data.response.sources[0].publishedAt, "2025-02-01T00:00:00.000Z");
    assert.equal(body.data.assistantMessage.sources[0].domain, "example.com");
    assert.equal(body.data.assistantMessage.sources[0].provider, "firecrawl");
    assert.ok(Number.isFinite(Date.parse(body.data.response.sources[0].retrievedAt)));
    assert.equal(
      body.data.assistantMessage.sources[0].retrievedAt,
      body.data.response.sources[0].retrievedAt
    );
  });
});

test("research extraction mode requires one URL and rejects an irrelevant search-provider selection", async () => {
  const store = new FakeConversationStore();
  await withServer({ store, research: { async extractWebsite() { assert.fail("Should reject before extraction."); } } }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const missingUrl = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Summarize this page.",
      research: true,
      researchMode: "extract"
    });
    assert.equal(missingUrl.status, 400);
    assert.equal((await missingUrl.json()).error.code, "WEBSITE_URL_REQUIRED");
    assert.equal(store.messages.length, 0);

    const wrongProvider = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Summarize https://example.com",
      research: true,
      researchMode: "extract",
      researchProvider: "exa"
    });
    assert.equal(wrongProvider.status, 400);
    assert.equal((await wrongProvider.json()).error.code, "INVALID_RESEARCH_PROVIDER");
    assert.equal(store.messages.length, 0);
  });
});

test("a research provider cannot be selected when research is disabled", async () => {
  const store = new FakeConversationStore();
  await withServer({ store }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Hello.",
      researchProvider: "exa"
    });

    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_RESEARCH_PROVIDER");
  });
});

test("an unavailable research provider is rejected before storing the user message", async () => {
  const store = new FakeConversationStore();
  const research = {
    providerStatuses: [{ id: "tavily", configured: true }],
    async webSearch() {
      throw new Error("should not search");
    }
  };
  await withServer({ store, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Research this.",
      research: true,
      researchProvider: "exa"
    });

    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "WEB_SEARCH_PROVIDER_UNAVAILABLE");
    assert.equal(store.messages.length, 0);
  });
});

test("research results stay out of answer text and are saved as separate sources", async () => {
  const store = new FakeConversationStore();
  const ai = {
    async *stream(input) {
      assert.ok(input.messages.some((message) => message.content.includes("https://example.com/study")));
      yield { type: "done", response: { text: "Use short review sessions." } };
    }
  };
  const research = {
    configured: true,
    async webSearch(query) {
      return {
        query,
        sources: [{ title: "Study guidance", url: "https://example.com/study", content: "Use short review sessions." }]
      };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Research a study routine for me.",
      research: true
    });
    await response.text();

    assert.equal(response.status, 200);
    const savedAssistant = store.messages.find((message) => message.role === "assistant");
    assert.equal(savedAssistant.content, "Use short review sessions.");
    assert.deepEqual(savedAssistant.sources.map(({ title, url, domain }) => ({ title, url, domain })), [{
      title: "Study guidance",
      url: "https://example.com/study",
      domain: "example.com"
    }]);
    assert.ok(Number.isFinite(Date.parse(savedAssistant.sources[0].retrievedAt)));
  });
});

test("explicit search mode researches every submitted message, including ordinary chat", async () => {
  const store = new FakeConversationStore();
  const searchQueries = [];
  const ai = {
    async generate() {
      return { text: "Here is a researched response." };
    }
  };
  const research = {
    configured: true,
    async webSearch(query) {
      searchQueries.push(query);
      return {
        query,
        sources: [{ title: "Current source", url: "https://example.com/current", content: "Relevant evidence." }]
      };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Hello",
      research: true,
      researchMode: "search"
    });

    assert.equal(response.status, 200);
    assert.deepEqual(searchQueries, ["Hello"]);
  });
});

test("opted-in auto research skips ordinary chat without using search or its request quota", async () => {
  const store = new FakeConversationStore();
  let searchCalls = 0;
  let aiCalls = 0;
  const ai = {
    async generate() {
      aiCalls += 1;
      return { text: "Photosynthesis lets plants convert light into energy." };
    }
  };
  const research = {
    async webSearch() {
      searchCalls += 1;
      return { query: "unused", sources: [] };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    for (let index = 0; index < 21; index += 1) {
      const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
        content: "Explain photosynthesis in simple terms.",
        research: true
      });
      assert.equal(response.status, 200, `message ${index + 1}`);
    }
    assert.equal(searchCalls, 0);
    assert.equal(aiCalls, 21);
    assert.equal(store.messages.filter((message) => message.role === "assistant").length, 21);
  });
});

test("explicit requests for online sources receive a notice when research is not enabled", async () => {
  const store = new FakeConversationStore();
  let aiCalled = false;
  const ai = {
    async generate() {
      aiCalled = true;
      return { text: "An unsupported answer." };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/messages`, {
      content: "Find sources about photosynthesis."
    });

    assert.equal(response.status, 200);
    assert.equal(aiCalled, false);
    assert.match((await response.json()).data.response.text, /Web research is off/);
  });
});

test("current questions receive a visible notice while research is off", async () => {
  const store = new FakeConversationStore();
  let aiCalled = false;
  const ai = {
    async *stream() {
      aiCalled = true;
      yield { type: "done", response: { text: "Unverified answer." } };
    }
  };

  await withServer({ store, ai }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Who is winning right now in the election in The Gambia?"
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.match(body, /event: text/);
    assert.match(body, /I haven't searched the web/);
    assert.match(body, /enable.*Research next message/s);
    assert.equal(aiCalled, false);
    assert.equal(store.messages.length, 2);
    assert.equal(store.messages[1].role, "assistant");
    assert.match(store.messages[1].content, /Web research is off/);

    const second = await (await post(baseUrl, {})).json();
    const responseJson = await post(`${baseUrl}/${second.data.conversation.id}/messages`, {
      content: "What are the latest election results?"
    });
    const jsonBody = await responseJson.json();
    assert.equal(responseJson.status, 200);
    assert.match(jsonBody.data.assistantMessage.content, /I haven't searched the web/);
    assert.equal(aiCalled, false);
  });
});

test("approved current follow-up searches with the earlier user-provided topic", async () => {
  const store = new FakeConversationStore();
  let searched;
  const ai = {
    async *stream() {
      yield { type: "done", response: { text: "I found current sources." } };
    }
  };
  const research = {
    configured: true,
    async webSearch(query) {
      searched = query;
      return {
        query,
        sources: [{ title: "Current election update", url: "https://example.com/election", content: "A current update." }]
      };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    await store.addMessage({
      userId: "user-1",
      conversationId,
      role: "user",
      content: "How is the election in The Gambia?"
    });
    await store.addMessage({
      userId: "user-1",
      conversationId,
      role: "assistant",
      content: "I need current sources to verify that."
    });

    const response = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Who is winning right now?",
      research: true
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.match(searched, /election in The Gambia/i);
    assert.match(searched, /Who is winning right now/i);
  });
});

test("current questions are not sent to the AI when web search returns no usable evidence", async () => {
  const store = new FakeConversationStore();
  let aiCalled = false;
  const ai = {
    async *stream() {
      aiCalled = true;
      yield { type: "done", response: { text: "Unverified answer." } };
    }
  };
  const research = {
    configured: true,
    async webSearch(query) {
      return {
        query,
        sources: [{ title: "Empty result", url: "https://example.com/empty", content: "  " }]
      };
    }
  };

  await withServer({ store, ai, research }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "What are the latest election results in The Gambia?",
      research: true
    });

    assert.equal(response.status, 422);
    assert.equal((await response.json()).error.code, "RESEARCH_NO_SOURCES");
    assert.equal(aiCalled, false);
  });
});

test("invalid research option is rejected before storing the user message", async () => {
  const store = new FakeConversationStore();
  await withServer({ store }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Research this",
      research: "yes"
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_RESEARCH_REQUEST");
    assert.equal(store.messages.length, 0);
  });
});

test("invalid one-time location is rejected before the user message is stored", async () => {
  const store = new FakeConversationStore();

  await withServer({ store }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const conversationId = created.data.conversation.id;
    const response = await post(`${baseUrl}/${conversationId}/stream`, {
      content: "Help me.",
      locationContext: { latitude: 91, longitude: -16, accuracy: 10 }
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.equal(body.error.code, "INVALID_LOCATION_CONTEXT");
    assert.equal(store.messages.length, 0);
  });
});

test("stale one-time location is rejected instead of being treated as current", async () => {
  const store = new FakeConversationStore();

  await withServer({ store }, async ({ baseUrl }) => {
    const created = await (await post(baseUrl, {})).json();
    const response = await post(`${baseUrl}/${created.data.conversation.id}/stream`, {
      content: "Where am I?",
      locationContext: {
        latitude: 13.45,
        longitude: -16.58,
        accuracy: 10,
        timestamp: new Date(Date.now() - 3 * 60 * 1000).toISOString()
      }
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "STALE_LOCATION_CONTEXT");
    assert.equal(store.messages.length, 0);
  });
});
