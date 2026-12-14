# AI Provider Layer (Batch 2)

_Verified against the providers' official documentation on 2026-11-21. Provider APIs change; the
adapters rely on model **discovery** and never on a built-in list of model names._

## What exists in this batch
Provider adapters (Groq, Google Gemini, OpenRouter, UnoRouter, Cloudflare Workers AI, plus a generic
OpenAI-compatible adapter for Ollama/LM Studio/vLLM/OpenAI), a provider registry, a model registry
with capability declarations, request/response/error normalization, streaming, and model discovery.

**Built on top of this in Batch 3** (see `AI_ROUTING.md`): model selection and scoring, retries,
circuit breakers and fail-over, provider health tracking, usage/cost tracking, the central
`AiService`. Adapters themselves still make exactly one attempt per call and only report
`retryable`/`retryAfterMs`; policy lives in the executor.

**Still not built**: conversation persistence, memory, tool *execution*.
Authenticated generate and streaming endpoints are documented in `AI_ROUTING.md`.

## Layout
```
src/ai/
  errors.js           ProviderError + error kinds (retryable / fallbackEligible)
  capabilities.js     capability names, confidence levels, model kinds
  request.js          provider-neutral request validation
  response.js         response, usage and tool-call helpers
  redact.js           secret redaction for anything that becomes a message or log field
  modelDescriptor.js  what an adapter reports per model
  http/               single-attempt HTTP client, abort scope (timeout + cancel), SSE parser
  providers/          BaseProvider, OpenAICompatibleProvider, Groq, OpenRouter, UnoRouter, Cloudflare, Gemini, Generic
  registry/           ProviderRegistry (discovery), ModelRegistry (status, policy, filtering)
  index.js            createAiRuntime({ config }) - builds everything, no network calls
src/config/aiConfig.js  environment + optional models file (pure, validated)
scripts/ai-smoke.mjs    controlled smoke test against real providers
```

## What the official docs confirmed (and what they did not)
| | Groq | Gemini | OpenRouter | UnoRouter | Cloudflare Workers AI |
|---|---|---|---|---|
| Chat endpoint | `POST {base}/chat/completions`, base `https://api.groq.com/openai/v1` | `POST /v1beta/models/{model}:generateContent` | `POST https://openrouter.ai/api/v1/chat/completions` | `POST {base}/chat/completions`, base `https://api.unorouter.com/v1` | `POST /client/v4/accounts/{id}/ai/v1/chat/completions` |
| Auth | Bearer | `x-goog-api-key` header (adapter never puts the key in a URL) | Bearer (+ optional `HTTP-Referer`, `X-OpenRouter-Title`) | Bearer | Bearer token with Workers AI permission |
| Streaming | SSE | `:streamGenerateContent?alt=sse` | SSE (comment lines to ignore; usage in a final empty-`choices` chunk) | SSE (OpenAI dialect) | SSE (OpenAI dialect) |
| Model discovery | `GET /models` (`id`, `active`, `context_window`) | `GET /v1beta/models` (paginated; token limits, `supportedGenerationMethods`, `thinking`) | `GET /api/v1/models` (modalities, `supported_parameters`, `context_length`, pricing) | `GET /models` (OpenAI-compatible model list; capability mapping uses explicit metadata only) | `GET /accounts/{id}/ai/models/search` (**item schema undocumented**) |
| Max-tokens parameter | `max_completion_tokens` | `generationConfig.maxOutputTokens` | `max_tokens` | `max_tokens` | `max_tokens` (**not confirmed in docs**) |
| Error format | `{error:{message,type,code}}` | `{error:{code,status,message}}` | `{error:{code,message,metadata}}`, can also arrive inside a 200 or mid-stream | OpenAI-compatible `{error:{message,code}}` | `{success:false, errors:[{code,message}]}` |

Gemini 3 models require **thought signatures** to be returned exactly as received in function-call
turns (otherwise HTTP 400). The adapter carries them as opaque `providerMetadata` and echoes them
in the same part; parallel tool results are grouped into one content block.

The chat UI supports up to four PNG/JPEG/WEBP/GIF images and UTF-8 text/source files per message.
Uploads are size-bounded, require explicit confirmation before provider processing, and are not
stored as conversation content; history stores only the message text and attachment names. Image
requests are routed only to models whose discovered metadata declares image input. PDF/DOCX parsing
is not implemented. UnoRouter vision capability is declared from its model metadata/catalog. The
separate image-generation action currently selects only UnoRouter model IDs ending in `:free`,
requires user confirmation in the UI, and does not persist returned images.

UnoRouter image generation currently uses the OpenAI-compatible
`POST {base}/images/generations` request shape (`model`, `prompt`, `n: 1`, `size`) and accepts a
base64 image or HTTPS result URL. The public catalog and model-discovery metadata establish which
models advertise image generation, but the live image-generation request/response contract has not
been verified against UnoRouter. Confirm it with a provider test account before relying on live
generation; no authenticated live request is made by the automated tests.

UnoRouter model IDs are discovered from the API-key-authorized `GET /v1/models` response. Use the
complete returned ID; `:free` is a pricing suffix, not a model ID by itself. A VS Code secret
reference such as `${input:chat.lm.secret.unorouter}` is specific to that editor integration; this
backend reads `UNOROUTER_API_KEY` from its server environment. A chat-completions model with vision
disabled is not an image-generation model.

## Contracts
**Request** (`generate` / `stream`): `{ model, messages[{role, content, toolCalls?, toolCallId?, providerMetadata?}], temperature?, topP?, maxOutputTokens?, stop?, seed?, responseFormat?, tools?, toolChoice? }`.
Content parts: `text`, `image` (base64, png/jpeg/webp/gif), `image_url` (https). Validated centrally
before any network call. Raw audio input parts are unsupported: chat voice dictation is transcribed
in the browser, and only its text transcript is sent through the normal conversation API. No audio
is uploaded to or processed by the backend.

**Response**: `{ id, providerId, model, text, toolCalls[], finishReason, usage, latencyMs, providerMetadata? }`.
`usage.source` is `provider` or `unavailable` - adapters never estimate; a caller that estimates
must label it so. Tool arguments that are not valid JSON are flagged with `argumentsError`.

**Stream events**: `text`, `tool_call`, `usage`, and exactly one final `done` (or a thrown
`ProviderError`). Stopping iteration early or aborting closes the connection.

**Errors** (`ProviderError.kind`): `auth, quota, rate_limit, timeout, network, cancelled,
invalid_request, context_length, model_not_found, content_filtered, unsupported, server_error,
invalid_response, unavailable, unknown`, each with `retryable`, `fallbackEligible`, `status`,
`retryAfterMs`. Credentials are redacted from every message. Redirects are refused.

## Capabilities and confidence
Every capability on a model is tagged: `declared` (the provider's API says so), `configured` (the
operator said so), or `assumed` (an adapter guess). Groq's and Cloudflare's lists say very little,
and Gemini says input capabilities vary by model without saying which, so many capabilities are only
`assumed` until you declare them. Selection can require a minimum confidence; **replacement models
default to trusted capabilities only**.

## Model status
`available` (in the provider's latest successful listing), `unverified` (config only; discovery has
not confirmed it), `unavailable` (provider no longer lists it / reports it inactive), `disabled`
(allow/block policy). Only `available` models are selectable by default. A failed discovery changes
nothing except recording that verification failed.

## Configuration
Environment variables are in `.env.example`. Optional `AI_MODELS_CONFIG_PATH` JSON file (secrets are
**not** allowed in it; custom providers read their key from a named environment variable):
```json
{
  "allowlist": ["groq:*", "openrouter:some-vendor/*"],
  "blocklist": [],
  "defaults": {
    "general": "groq:<model-id-from-discovery>",
    "providers": { "groq": "<model-id-from-discovery>" }
  },
  "customProviders": [
    { "id": "ollama", "displayName": "Ollama (local)", "baseUrl": "http://localhost:11434/v1" },
    { "id": "ollama_cloud", "displayName": "Ollama Cloud", "baseUrl": "https://ollama.com/v1", "apiKeyEnv": "OLLAMA_API_KEY" }
  ],
  "models": [
    {
      "provider": "groq", "id": "<model-id-from-discovery>",
      "capabilities": ["tool_calling", "json_mode", "coding"],
      "excludeCapabilities": [], "tags": ["fast"], "contextWindow": 131072
    }
  ]
}
```
Use real ids from `node scripts/ai-smoke.mjs`. Invalid files stop start-up with a precise message.
Base-URL overrides must be `https` in production (plain `http` only for localhost).

### Bundled provider routing policy

The included `ai-models.free-only.json` path is retained for compatibility. Its allowlist permits
Groq models, OpenRouter/UnoRouter model IDs ending in `:free`, and Gemini/Cloudflare model IDs.
The centralized `FreeModelPolicy` is the fail-closed eligibility boundary. It delegates the actual
provider decision to each adapter's `freeEligibility(model)` contract. OpenRouter and UnoRouter
adapters require verified zero input/output pricing, Gemini and Cloudflare adapters consult the
cached official pricing catalog, and Groq reports its free-quota policy. Unknown, paid, or
unverified IDs are rejected. Custom providers remain excluded unless they implement the contract.
The smoke script refuses generation with a model excluded by the current allow/block policy or free
eligibility policy.

The official catalog cache refreshes periodically and retains the last successful result after a
temporary docs-fetch failure. A provider with no successful cache fails closed. Provider model
discovery also refreshes periodically, so discontinued models disappear from the routing pool.
Rate-limited models are not permanently removed; the existing health monitor applies cooldowns,
then makes them eligible again after the cooldown or successful probe.

The allowlist applies to chat model routing, not to web research or page extraction. Configured
Tavily, Exa, and Brave keys enable their search adapters alongside keyless DuckDuckGo. Firecrawl
and Jina Reader are available for page extraction, and Tavily also powers asynchronous Deep
Research when its key is configured. These provider calls are separate from free-only model
selection and may consume provider credits or incur charges according to account settings.
An authorized chat research request queries each configured search provider in parallel for
independent evidence; API clients can pin one provider when they need a single-provider request.
The search query and recent user context are sent to every provider used, and the answer receives
per-source provider attribution plus any partial-coverage status.

UnoRouter models are discovered from the models returned for the configured API key; the allowlist
does not pin a single model ID. Every discovered model that is allowed and compatible with the
request can be selected or used as a fallback. Rate limits are retried per the configured retry
policy before failover. Failover is bounded by `AI_MAX_ATTEMPTS` (default 100, maximum 100) and
`AI_TOTAL_TIMEOUT_MS` (default 120 seconds), so a request cannot guarantee trying an arbitrarily
large catalog or models the key cannot access.

Ollama is not a built-in provider, and setting `OLLAMA_API_KEY` alone does not enable it. It must be
declared under `customProviders` with a reachable `baseUrl` and an allowlist entry. Ollama Cloud is
a separate hosted service that can require credits or a subscription. Local Ollama can be added as
a custom provider without remote inference charges, but requires your own machine and hardware; a
Railway deployment cannot reach a `localhost` Ollama server on your development device.

## Adding a provider
Implement a `BaseProvider` subclass (or configure a `customProviders` entry for any OpenAI-dialect
server), implement `freeEligibility(model)` for any provider that should participate in free-only
mode, and register it in `createAiRuntime`. The central router and chat service remain unchanged.

## Live verification
```bash
node scripts/ai-smoke.mjs                       # discovery only
node scripts/ai-smoke.mjs --run --model groq:<model-id>             # subject to free-tier limits
node scripts/ai-smoke.mjs --run --model openrouter:<model-id:free>  # ID must end in :free
```

## Known limitations / not verified against live providers
- **No live provider call has been made** (no credentials were available). Behaviour is verified
  against fake HTTP servers built from the official documentation. Run the smoke script.
- Groq and Cloudflare streaming may not report usage (adapters do not send `stream_options`, which
  neither provider's docs confirmed); usage then reads `unavailable`.
- Cloudflare: model-list item fields and the `max_tokens` parameter name are not specified in the
  docs I could verify; parsing is tolerant and capabilities there are mostly unset.
- Gemini: schema-constrained output (`json_schema`) is not implemented (JSON mode is); remote image
  URLs are refused - the caller must fetch images through an SSRF-protected fetcher and send base64.
- Gemini tool schemas are reduced to the OpenAPI subset Gemini accepts (unsupported keywords such as
  `additionalProperties`, `pattern` are dropped); `$ref` is rejected.
- Provider availability can depend on region/account; such errors are reported as `unavailable`.
- A model's *declared* capabilities come from provider metadata that can be wrong or stale.
- Successful response bodies are capped at 16 MB; provider error bodies are read with a smaller bound.
