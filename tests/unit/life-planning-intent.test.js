import assert from "node:assert/strict";
import test from "node:test";
import { isLifePlanningIntent } from "../../src/life/lifePlanningIntent.js";

test("recognizes personal advice and future-planning requests", () => {
  for (const prompt of [
    "What should I do?",
    "What should I do tomorrow?",
    "What will I do with my life?",
    "Help me plan my future",
    "Based on what you know about me, what is my next step?",
    "Could you advise me on how to turn my electrical skills into income?",
    "Which career would fit me best?",
    "Should I move closer to my family?",
    "How can I use my faith and values to make this decision?",
    "Summarize my activities from last week.",
    "Show me what I bought last month.",
    "Summarize my spending this month.",
    "Show my daily ledger.",
    "Give me my weekly ledger.",
    "How much did I earn last week?",
    "¿Qué debería hacer con mi vida?"
  ]) {
    assert.equal(isLifePlanningIntent(prompt), true, prompt);
  }
});

test("does not load personal memory for unrelated tasks", () => {
  for (const prompt of [
    "What should I do with this TypeScript error?",
    "How do I fix this JavaScript bug?",
    "Explain the history of the internet",
    "Explain how solar panels work",
    "Find pharmacies near Kotu"
  ]) {
    assert.equal(isLifePlanningIntent(prompt), false, prompt);
  }
});
