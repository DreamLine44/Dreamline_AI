import { createAiRuntime } from "../../src/ai/index.js";
import { MemoryUsageStore } from "../../src/ai/usage/stores.js";
import { loadAiConfig } from "../../src/config/aiConfig.js";
import { sendJson, startFakeServer, startSse, writeSse } from "./fakeProviderServer.js";

export const KEYS = { groq: "gsk_world_key_1234567890", openrouter: "sk-or-v1-world-key-1234", gemini: "AIzaWorldKey1234567890abcdefghijk" };

export const completion = (text, { usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish = "stop", toolCalls } = {}) => ({
  id: "c1",
  choices: [{ finish_reason: toolCalls ? "tool_calls" : finish, message: { role: "assistant", content: text, ...(toolCalls && { tool_calls: toolCalls }) } }],
  ...(usage && { usage })
});
export const ok = (text, opts) => (_r, _q, res) => sendJson(res, 200, completion(text, opts));
export const fail = (status, message = "boom", headers) => (_r, _q, res) => sendJson(res, status, { error: { message } }, headers);
export const sse = (events) => (_r, _q, res) => { startSse(res); for (const e of events) writeSse(res, e); res.end(); };
export const chunk = (content) => ({ choices: [{ delta: { content } }] });
export const finish = (usage) => ({ choices: [{ delta: {}, finish_reason: "stop" }], ...(usage && { usage }) });

const GROQ_MODELS = [{ id: "g1", active: true, context_window: 131072 }];
const OR_MODELS = [{ id: "o1", name: "O1", context_length: 64000, architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools", "response_format"], pricing: { prompt: "0.000001", completion: "0.000002" } }];
const GEM_MODELS = [{ name: "models/m1", inputTokenLimit: 32000, outputTokenLimit: 4096, supportedGenerationMethods: ["generateContent"] }];

export const baseModelsFile = () => ({
  routing: { providerPriority: ["groq", "openrouter", "gemini"] },
  models: [
    { provider: "groq", id: "g1", capabilities: ["text_generation", "streaming", "tool_calling", "json_mode"] },
    { provider: "gemini", id: "m1", capabilities: ["text_generation", "streaming"] }
  ]
});

/**
 * One fake server hosting all three providers under path prefixes. `b.<provider>.chat` is called
 * for every completion request as (record, req, res, callNumber); tests replace them per scenario.
 */
export async function makeWorld({ use = ["groq", "openrouter"], modelsFile = baseModelsFile(), env = {}, groqModels = GROQ_MODELS, orModels = OR_MODELS, usageStore = new MemoryUsageStore(), logger } = {}) {
  const counts = { groq: 0, openrouter: 0, gemini: 0 };
  const b = {
    groq: { chat: ok("groq says hi") },
    openrouter: { chat: ok("openrouter says hi") },
    gemini: { chat: (_r, _q, res) => sendJson(res, 200, { candidates: [{ content: { parts: [{ text: "gemini says hi" }] }, finishReason: "STOP" }] }), stream: null }
  };
  const server = await startFakeServer((record, req, res) => {
    const p = record.path;
    if (p === "/groq/openai/v1/models") return sendJson(res, 200, { data: groqModels });
    if (p === "/or/api/v1/models") return sendJson(res, 200, { data: orModels });
    if (p === "/gem/v1beta/models") return sendJson(res, 200, { models: GEM_MODELS });
    if (p === "/groq/openai/v1/chat/completions") return b.groq.chat(record, req, res, ++counts.groq);
    if (p === "/or/api/v1/chat/completions") return b.openrouter.chat(record, req, res, ++counts.openrouter);
    if (p.startsWith("/gem/v1beta/models/")) return (p.includes("streamGenerateContent") && b.gemini.stream ? b.gemini.stream : b.gemini.chat)(record, req, res, ++counts.gemini);
    return sendJson(res, 404, { error: { message: `unexpected path ${p}` } });
  });

  const environment = { AI_RETRY_BASE_DELAY_MS: "10", AI_RETRY_MAX_DELAY_MS: "20", FREE_ONLY_MODE: "false", ...env };
  if (use.includes("groq")) Object.assign(environment, { GROQ_API_KEY: KEYS.groq, GROQ_BASE_URL: `${server.url}/groq/openai/v1` });
  if (use.includes("openrouter")) Object.assign(environment, { OPENROUTER_API_KEY: KEYS.openrouter, OPENROUTER_BASE_URL: `${server.url}/or/api/v1` });
  if (use.includes("gemini")) Object.assign(environment, { GEMINI_API_KEY: KEYS.gemini, GEMINI_BASE_URL: `${server.url}/gem` });
  environment.AI_MODELS_CONFIG_PATH = "/virtual/models.json";

  const config = loadAiConfig(environment, { readFileSync: () => JSON.stringify(modelsFile) });
  const runtime = createAiRuntime({ config, usageStore, logger });
  await runtime.providers.discoverModels();
  return { runtime, service: runtime.service, server, b, counts, store: usageStore, close: () => server.close() };
}

export const hello = (extra = {}) => ({ messages: [{ role: "user", content: "hi there" }], userId: "u1", requestId: "req-1", ...extra });
export const lastUsage = async (store, userId = "u1") => (await store.history({ userId, limit: 1 }))[0];
