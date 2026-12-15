import assert from "node:assert/strict";
import test from "node:test";
import { isLifePlanningIntent } from "../../src/life/lifePlanningIntent.js";

test("recognizes personal advice and future-planning requests", () => {
  for (const prompt of [
    "What should I do?",
    "What will I do with my life?",
    "Help me plan my future",
    "Based on what you know about me, what is my next step?",
    "¿Qué debería hacer con mi vida?"
  ]) {
    assert.equal(isLifePlanningIntent(prompt), true, prompt);
  }
});

test("does not load personal memory for unrelated tasks", () => {
  for (const prompt of [
    "What should I do with this TypeScript error?",
    "Explain the history of the internet",
    "Find pharmacies near Kotu"
  ]) {
    assert.equal(isLifePlanningIntent(prompt), false, prompt);
  }
});
