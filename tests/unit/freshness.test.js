import assert from "node:assert/strict";
import test from "node:test";
import {
  requestedNearbyCategory,
  requiresFreshResearch,
  requiresLocationContext,
  requiresLocalWeather,
  shouldUseWebSearch
} from "../../src/research/freshness.js";

test("detects explicit requests for current information and current-affairs questions", () => {
  for (const prompt of [
    "Who is winning right now?",
    "What are the latest election results in The Gambia?",
    "How is the election in The Gambia?",
    "Who is the president of The Gambia?",
    "As of today, what is the result?",
    "What is happening around me?",
    "What is the nearest hospital?"
  ]) {
    assert.equal(requiresFreshResearch(prompt), true, prompt);
  }
});

test("does not require research for ordinary questions or general election explanations", () => {
  for (const prompt of [
    "Help me plan my day.",
    "Explain a tricky idea in simple terms.",
    "How do elections work?"
  ]) {
    assert.equal(requiresFreshResearch(prompt), false, prompt);
  }
});

test("web-search intent detects fresh or explicitly requested evidence without searching ordinary chat", () => {
  for (const prompt of [
    "What is happening in The Gambia right now?",
    "Search the web for the latest phone prices.",
    "Research this topic and include sources.",
    "Please provide links to current official guidance."
  ]) {
    assert.equal(shouldUseWebSearch(prompt), true, prompt);
  }

  for (const prompt of [
    "Hi!",
    "Explain photosynthesis in simple terms.",
    "Help me write a thank-you note.",
    "How do elections work?",
    "What is happening in the story I am writing?"
  ]) {
    assert.equal(shouldUseWebSearch(prompt), false, prompt);
  }
});

test("location intent is kept separate from ordinary general web freshness", () => {
  for (const prompt of [
    "Where am I?",
    "What is happening around me?",
    "What is the nearest hospital?"
  ]) {
    assert.equal(requiresLocationContext(prompt), true, prompt);
  }
  assert.equal(requestedNearbyCategory("Find the nearest hospital."), "hospitals");
  assert.equal(requestedNearbyCategory("Which pharmacy is closest?"), "pharmacy");
  assert.equal(requestedNearbyCategory("Find the closest restaurant."), "food");
  assert.equal(requestedNearbyCategory("Find pharmacies nearby."), "pharmacy");
  assert.equal(requestedNearbyCategory("Find a grocery store near me."), "groceries");
  assert.equal(requestedNearbyCategory("Find the nearest bus station."), "transit");
  assert.equal(requestedNearbyCategory("where is the nearby petrol sataion"), "fuel");
  assert.equal(requestedNearbyCategory("Find the nearest gasoline station."), "fuel");
  assert.equal(requiresLocationContext("where is the nearby petrol sataion"), true);
  assert.equal(requiresFreshResearch("where is the nearby petrol sataion"), true);
  assert.equal(requiresLocalWeather("Is it raining where I am?"), true);
  assert.equal(requiresLocalWeather("What's the weather?"), true);
});

test("Spanish current, local, and nearby prompts are classified without mistaking general explanations for current research", () => {
  assert.equal(requiresFreshResearch("¿Quién ganó las elecciones hoy?"), true);
  assert.equal(requiresFreshResearch("¿Cómo funcionan las elecciones?"), false);
  assert.equal(shouldUseWebSearch("Busca las últimas noticias de Gambia."), true);

  assert.equal(requiresLocationContext("¿Dónde estoy?"), true);
  assert.equal(requestedNearbyCategory("¿Cuál es el hospital más cercano?"), "hospitals");
  assert.equal(requestedNearbyCategory("Encuentra una farmacia cerca de mí."), "pharmacy");
  assert.equal(requiresLocationContext("¿Qué tiempo hace aquí?"), true);
  assert.equal(requiresLocalWeather("¿Va a llover aquí?"), true);
});

test("weather for a named place uses current web research rather than demanding device location", () => {
  assert.equal(requiresFreshResearch("What's the weather in Banjul?"), true);
  assert.equal(requiresLocationContext("What's the weather in Banjul?"), false);
  assert.equal(requiresLocalWeather("What's the weather in Banjul?"), false);
});
