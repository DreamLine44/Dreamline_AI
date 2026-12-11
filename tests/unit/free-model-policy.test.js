import assert from "node:assert/strict";
import test from "node:test";
import { FreeModelPolicy } from "../../src/ai/free/FreeModelPolicy.js";

const model = (providerId, id, pricing) => ({
  providerId,
  id,
  status: "available",
  pricing
});

test("free-only policy requires zero pricing for OpenRouter and UnoRouter", () => {
  const policy = new FreeModelPolicy({ enabled: true, catalog: { isFree: () => false } });
  const zero = { inputPerMillionTokens: 0, outputPerMillionTokens: 0 };
  assert.equal(policy.isEligible(model("openrouter", "vendor/model:free", zero)).eligible, true);
  assert.equal(policy.isEligible(model("unorouter", "vendor/model:free", { ...zero, freeEligible: true })).eligible, true);
  assert.equal(policy.isEligible(model("unorouter", "vendor/model:free", zero)).eligible, false);
  assert.equal(policy.isEligible(model("openrouter", "vendor/model", zero)).eligible, false);
  assert.equal(policy.isEligible(model("openrouter", "vendor/model:free", { inputPerMillionTokens: 0.1, outputPerMillionTokens: 0 })).eligible, false);
  assert.equal(policy.isEligible(model("openrouter", "vendor/model:free")).eligible, false);
});

test("free-only policy accepts Gemini and Cloudflare only when the official catalog verifies them", () => {
  const policy = new FreeModelPolicy({
    enabled: true,
    catalog: {
      isFree: (providerId, modelId) => providerId === "gemini" && modelId === "gemini-4-hydrogen"
    }
  });
  assert.equal(policy.isEligible(model("gemini", "gemini-4-hydrogen")).eligible, true);
  assert.equal(policy.isEligible(model("gemini", "gemini-4-carbon")).eligible, false);
  assert.equal(policy.isEligible(model("cloudflare", "@cf/openai/gpt-oss-120b")).eligible, false);
});

test("free-only policy preserves Groq free-quota routing and rejects custom providers", () => {
  const policy = new FreeModelPolicy({ enabled: true, catalog: { isFree: () => false } });
  assert.equal(policy.isEligible(model("groq", "llama")).eligible, true);
  assert.equal(policy.isEligible(model("ollama", "llama")).eligible, false);
});
