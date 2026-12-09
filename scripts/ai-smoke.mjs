// Controlled smoke test against REAL providers. Needs real credentials in a local env file.
//
//   node scripts/ai-smoke.mjs                       discovery only (one cheap model-list call per provider)
//   node scripts/ai-smoke.mjs --run --model groq:some-model-id
//   node scripts/ai-smoke.mjs --run                 uses each provider's default from defaults.providers
//
// Generation calls may use free-tier quota or cost money, so they only happen with --run and
// are tiny (16 output tokens). Keys are never printed.
import "../src/config/env.js";
import { createAiRuntime } from "../src/ai/index.js";
import { ModelRegistry } from "../src/ai/registry/ModelRegistry.js";
import { loadAiConfig } from "../src/config/aiConfig.js";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const runtime = createAiRuntime({ config: loadAiConfig(process.env, { isProduction: process.env.NODE_ENV === "production" }) });
const configured = runtime.providers.configured();
if (!configured.length) {
  console.log("No provider credentials found. Set at least one key in .env.development.local or .env (see .env.example).");
  process.exit(0);
}

let failures = 0;
const fail = (message) => {
  failures += 1;
  console.log(`  FAIL ${message}`);
};

console.log("== Discovery ==");
const discovery = await runtime.providers.discoverModels();
for (const result of discovery) {
  if (result.ok) console.log(`  ok   ${result.providerId}: ${result.count} models listed`);
  else fail(`${result.providerId}: discovery failed (${result.errorKind})`);
}
for (const provider of runtime.providers.list().filter((p) => !p.configured)) console.log(`  skip ${provider.id}: ${provider.unconfiguredReason}`);

if (flag("--run")) {
  console.log("\n== Generation (tiny requests) ==");
  const explicit = option("--model");
  const targets = explicit
    ? [ModelRegistry.parseRef(explicit)].filter(Boolean)
    : configured.map((p) => runtime.models.getDefault({ providerId: p.id })).filter(Boolean).map((m) => ({ providerId: m.providerId, modelId: m.id }));
  if (!targets.length) console.log("  nothing to run: pass --model provider:model-id or set defaults.providers in the models config");

  for (const { providerId, modelId } of targets) {
    const provider = runtime.providers.get(providerId);
    const label = `${providerId}:${modelId}`;
    if (!provider?.configured) {
      fail(`${label}: provider not configured`);
      continue;
    }
    const model = runtime.models.get(ModelRegistry.ref(providerId, modelId));
    if (model?.status !== "available") {
      fail(`${label}: model is not available under the current model allow/block policy`);
      continue;
    }
    const request = { model: modelId, messages: [{ role: "user", content: "Reply with the single word: ok" }], maxOutputTokens: 16, temperature: 0 };
    try {
      const out = await provider.generate(request);
      console.log(`  ok   ${label} generate: "${out.text.trim().slice(0, 40)}" finish=${out.finishReason} ${out.latencyMs}ms usage=${out.usage.source}${out.usage.totalTokens != null ? `(${out.usage.totalTokens})` : ""}`);
      let streamed = "";
      let done;
      for await (const event of provider.stream(request)) {
        if (event.type === "text") streamed += event.delta;
        if (event.type === "done") done = event.response;
      }
      if (!done) fail(`${label} stream: no done event`);
      else console.log(`  ok   ${label} stream:   "${streamed.trim().slice(0, 40)}" finish=${done.finishReason} ${done.latencyMs}ms usage=${done.usage.source}`);
    } catch (error) {
      fail(`${label}: ${error.kind ?? "error"}${error.status ? ` (HTTP ${error.status})` : ""}: ${error.message}`);
    }
  }
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
