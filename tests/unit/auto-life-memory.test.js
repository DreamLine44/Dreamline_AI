import assert from "node:assert/strict";
import test from "node:test";
import { createAutoLifeMemory } from "../../src/life/autoLifeMemory.js";

test("life chat memories preserve the user's own words and categorize personal context", () => {
  assert.deepEqual(createAutoLifeMemory("I am Muslim and my skill is electrical work."), {
    title: "I am Muslim and my skill is electrical work",
    content: "I am Muslim and my skill is electrical work.",
    category: "value",
    occurredAt: null,
    tags: []
  });
  assert.equal(createAutoLifeMemory("I dream of opening a community workshop.").category, "dream");
  assert.equal(createAutoLifeMemory("How can I learn faster?"), null);
  assert.equal(createAutoLifeMemory("Tell me about yourself."), null);
  assert.equal(createAutoLifeMemory("Summarize my spending this month in a table."), null);
  assert.equal(createAutoLifeMemory("Show me what I bought yesterday."), null);
});

test("life journal entries include health, hygiene, daily activity, purchase, and explicit event dates", () => {
  assert.equal(createAutoLifeMemory("I have asthma and use an inhaler.")?.category, "health");
  assert.equal(createAutoLifeMemory("I showered and brushed my teeth this morning.")?.category, "hygiene");
  assert.equal(createAutoLifeMemory("I visited my sister and walked home at 6 PM.")?.category, "activity");
  assert.equal(createAutoLifeMemory("Bought groceries for dinner today.")?.category, "purchase");
  assert.equal(createAutoLifeMemory("I buy groceries every week.")?.category, "purchase");
  assert.equal(createAutoLifeMemory("I write in my journal every night.")?.category, "activity");
  assert.equal(createAutoLifeMemory("I spent $50 on groceries.")?.category, "ledger");
  assert.equal(createAutoLifeMemory("I paid D 100 for fuel.")?.category, "ledger");
  assert.equal(createAutoLifeMemory("Earned 500 dalasi from weekend work.")?.category, "ledger");
  assert.equal(createAutoLifeMemory("My daily ledger: groceries D100, transport D25.")?.category, "ledger");
  assert.equal(createAutoLifeMemory("I spent 2 hours studying.")?.category, "activity");

  const dated = createAutoLifeMemory("I bought groceries on 2026-03-15 at 17:20.");
  assert.equal(dated?.occurredAt.toISOString(), "2026-03-15T00:00:00.000Z");
  assert.equal(dated.title, "I bought groceries on 2026-03-15 at 17:20");
  assert.match(dated.content, /17:20/);
  assert.equal(createAutoLifeMemory("I attended an appointment on March 15, 2026.")?.occurredAt.toISOString(), "2026-03-15T00:00:00.000Z");
  assert.equal(createAutoLifeMemory("I bought groceries yesterday.", {
    now: new Date("2026-12-15T02:00:00.000Z"),
    timeZone: "America/Los_Angeles"
  })?.occurredAt.toISOString(), "2026-12-13T00:00:00.000Z");
});

test("life chat does not copy empty, oversized, or apparent credentials into long-term memories", () => {
  assert.equal(createAutoLifeMemory("  "), null);
  assert.equal(createAutoLifeMemory(`I want this remembered. ${"x".repeat(32_000)}`), null);
  assert.equal(createAutoLifeMemory("My password is hunter2"), null);
  assert.equal(createAutoLifeMemory("My API key: secret-value"), null);
  assert.equal(createAutoLifeMemory("My bank account is 123456789"), null);
  assert.equal(createAutoLifeMemory("I paid groceries from bank account 123456789."), null);
  assert.equal(createAutoLifeMemory("I paid $50 from my bank account for groceries.")?.category, "ledger");
});
