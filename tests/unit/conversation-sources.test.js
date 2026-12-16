import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { ConversationMessage } from "../../src/database/models/ConversationMessage.js";
import { normalizeConversationSources } from "../../src/conversations/sources.js";

test("conversation sources are normalized, deduplicated and limited to ten HTTPS links", () => {
  const sources = normalizeConversationSources([
    {
      title: " Example ",
      url: "https://EXAMPLE.com/article",
      publishedAt: "2026-01-02",
      provider: "ExA",
      retrievedAt: "2026-01-03"
    },
    { title: "Duplicate", url: "https://example.com/article" },
    ...Array.from({ length: 12 }, (_, index) => ({
      title: `Source ${index}`,
      url: `https://source${index}.example/article`
    }))
  ]);

  assert.equal(sources.length, 10);
  assert.deepEqual(sources[0], {
    title: "Example",
    url: "https://example.com/article",
    domain: "example.com",
    publishedAt: "2026-01-02",
    provider: "exa",
    retrievedAt: "2026-01-03T00:00:00.000Z"
  });
});

test("conversation sources reject non-HTTPS URLs and malformed inputs", () => {
  assert.throws(() => normalizeConversationSources([{ title: "Unsafe", url: "http://example.com" }]), {
    code: "INVALID_RESEARCH_SOURCES"
  });
  assert.throws(() => normalizeConversationSources([{ title: "Credential URL", url: "https://user:pass@example.com/" }]), {
    code: "INVALID_RESEARCH_SOURCES"
  });
  assert.throws(() => normalizeConversationSources([{
    title: "Oversized URL",
    url: `https://example.com/${"a".repeat(2048)}`
  }]), { code: "INVALID_RESEARCH_SOURCES" });
  assert.throws(() => normalizeConversationSources([null]), {
    code: "INVALID_RESEARCH_SOURCES"
  });
  assert.throws(() => normalizeConversationSources([{
    title: "Invalid provider",
    url: "https://example.com",
    provider: "not a provider"
  }]), { code: "INVALID_RESEARCH_SOURCES" });
  assert.throws(() => normalizeConversationSources([{
    title: "Invalid retrieval time",
    url: "https://example.com",
    retrievedAt: "not a date"
  }]), { code: "INVALID_RESEARCH_SOURCES" });
});

test("conversation messages remain backward-compatible when old records have no sources", async () => {
  const message = new ConversationMessage({
    userId: new mongoose.Types.ObjectId(),
    conversationId: new mongoose.Types.ObjectId(),
    sequence: 1,
    role: "assistant",
    content: "Existing response"
  });

  assert.deepEqual(message.sources, []);
  await message.validate();
});

test("conversation message schema preserves valid source provenance", async () => {
  const message = new ConversationMessage({
    userId: new mongoose.Types.ObjectId(),
    conversationId: new mongoose.Types.ObjectId(),
    sequence: 1,
    role: "assistant",
    content: "Research response",
    sources: [{
      title: "Example",
      url: "https://example.com/article",
      domain: "example.com",
      provider: "exa",
      retrievedAt: "2026-01-03T00:00:00.000Z"
    }]
  });

  await message.validate();
  assert.equal(message.sources[0].provider, "exa");
  assert.equal(message.sources[0].retrievedAt, "2026-01-03T00:00:00.000Z");
});

test("conversation message schema rejects more than ten or unsafe persisted sources", async () => {
  const overLimit = new ConversationMessage({
    userId: new mongoose.Types.ObjectId(),
    conversationId: new mongoose.Types.ObjectId(),
    sequence: 1,
    role: "assistant",
    content: "Response",
    sources: Array.from({ length: 11 }, (_, index) => ({
      title: `Source ${index}`,
      url: `https://source${index}.example/`,
      domain: `source${index}.example`
    }))
  });
  const message = new ConversationMessage({
    userId: new mongoose.Types.ObjectId(),
    conversationId: new mongoose.Types.ObjectId(),
    sequence: 1,
    role: "assistant",
    content: "Response",
    sources: [
      { title: "Unsafe", url: "http://example.com", domain: "example.com" }
    ]
  });

  await assert.rejects(() => overLimit.validate(), (error) => {
    assert.ok(error.errors.sources);
    return true;
  });
  await assert.rejects(() => message.validate(), (error) => {
    assert.ok(error.errors["sources.0.url"]);
    return true;
  });
});
