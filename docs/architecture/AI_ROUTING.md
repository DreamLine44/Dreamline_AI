# AI Routing, Reliability and Usage (Batch 3)

`AiService` (`src/ai/AiService.js`) is the one entry point for AI work. Everything below happens for
every call, in this order. Nothing else should talk to a provider directly.

```
validate request -> usage limits -> classify task -> select candidates (router)
  -> execute with retries / fail-over (executor, health) -> verify answer
  -> record usage -> return result (or an honest error)
```
The authenticated HTTP API exposes it at `POST /api/v1/ai/generate` and
`POST /api/v1/ai/stream`. Both use `app.locals.ai.service`; callers cannot pin a model or disable
automatic fail-over. The authenticated user ID and request ID are assigned by middleware, not
accepted from the body.

Generate accepts `messages` and optional `tools`, `toolChoice`, `responseFormat`,
`maxOutputTokens`, `temperature`, `topP`, `stop`, `seed`, and `task` fields. It returns the normal
`{ success: true, data }` envelope. Stream uses `text/event-stream` and emits JSON `data` frames
named for each event type (`text`, `tool_call`, `done`). If an error occurs after headers are sent,
the stream ends with a safe `error` event; if it occurs before streaming starts, the regular API
error envelope is returned. The request abort signal is passed to the service on disconnect.

Conversation turns that need separate web research or local weather first run the same candidate
selection as a preflight. If no suitable model is available, the route stops before calling those
external data providers. The preflight candidate order is carried into final generation; after
retrieved context is added, the router revalidates candidates and can remove models that no longer
fit. Location-only answers and nearby-place lookups use their dedicated deterministic services and
do not call a language model. Other AI turns are routed by `AiService` before any model provider is
called.

## 1. Choosing a model (`ModelRouter`)
Two separate questions:

**Hard requirements - a model failing any is never returned.**
Capabilities the request itself needs (tools, images, JSON mode, JSON schema, streaming); adapter
support for them; model status `available`; provider configured; context window big enough for the
smallest viable version of the conversation plus the output reserve; requested output not above the
model's maximum; health (circuit closed or recovering, not rate-limit cooling down); user "avoid"
list; allow/block policy. If nothing qualifies the service says so (`NO_SUITABLE_MODEL`) instead of
using an unsuitable model.

**Scoring - ranks the allowed models.** Components (0-1): quality (task fit), latency (observed),
reliability (observed success rate), cost (provider-published prices), priority (operator lists).
Weights depend on task complexity, so hard tasks favour quality and trivial ones favour speed/cost;
the cheapest or fastest model is not automatically chosen.

| complexity | quality | latency | reliability | cost | priority |
|---|---|---|---|---|---|
| low | 0.20 | 0.40 | 0.25 | 0.10 | 0.05 |
| medium | 0.30 | 0.30 | 0.25 | 0.10 | 0.05 |
| high | 0.45 | 0.25 | 0.20 | 0.05 | 0.05 |

Overridable under `routing.weights` in the models file. Quality starts at 0.5 and is raised for
reasoning/coding tasks by `reasoning` / `coding` capability (or `coding` tag), for high complexity by
reasoning, 100k+ context and the `strong` tag, for low complexity by the `fast` tag, and lowered when
older messages would have to be trimmed. Unknown latency/success rate/price score neutral. User
preference adds +0.30 (model) or +0.15 (provider) after weighting.
After scoring, candidate order keeps the highest-ranked candidate first, then puts the highest-ranked
candidate from every other provider ahead of additional candidates from providers already represented.
This keeps model priority meaningful while helping fail-over leave an unhealthy provider sooner.

**Trusted capabilities.** Capabilities are `declared` (provider API), `configured` (operator) or
`assumed` (adapter guess). By default a model relying on an *assumed* capability the request needs
(tools, images, JSON...) is ranked lower (x0.6) but stays available as a fallback; `capabilityPolicy:
"strict"` excludes it. Text generation and streaming are exempt: they are what "chat model" and the
adapter already guarantee.

**Task classification** is a transparent keyword/size heuristic (`general | coding | reasoning`,
`low | medium | high`). It only nudges scoring. Callers can pass `task` to override it.

**Assistant identity:** each candidate request receives a server-side system instruction identifying
the app as DreamLine AI and supplying that candidate's exact model reference. It tells the model not
to invent a personal name or organizational affiliation and to answer in the user's language. This
reduces identity hallucinations; small models can still ignore instructions, so `data.model.ref` in
the API response remains the authoritative model identifier.

**Manual selection** (`manualModel`) needs `authorization.manualModelSelection === true`
(`403 MODEL_SELECTION_FORBIDDEN` otherwise), is held to the same hard requirements
(`409 MODEL_NOT_SUITABLE` / `404 AI_MODEL_NOT_FOUND`) and is **pinned**: no fail-over to a different
model, because the caller asked for that one.

## 2. Retries and fail-over (`FallbackExecutor`)
| failure | action |
|---|---|
| transient (timeout, 5xx, network, invalid answer) | retry the same model up to `AI_MAX_RETRIES_PER_MODEL` with exponential backoff + jitter |
| rate limit | retry the same model according to `Retry-After` and `AI_MAX_RETRIES_PER_MODEL`; if the wait is too long or retries are used up, fail over to the next candidate |
| auth / quota / region / model missing / unsupported | no retry; next candidate (and health blocks the rest of that provider/model) |
| context too long | next candidate with a **larger** window |
| invalid request, blocked content | **stop** - another model would not help |
| cancelled | stop; no health impact |
| everything failed / attempt limit (`AI_MAX_ATTEMPTS`, default and maximum 100) / deadline (`AI_TOTAL_TIMEOUT_MS`, default 120 seconds) | `503 AI_PROVIDERS_UNAVAILABLE` with every attempt listed |

Fail-over only ever lands on candidates the router already proved compatible. Each fallback attempt
re-trims the same full history to that model's window (context is preserved, not shared state).

**Streaming:** retry and fail-over are possible only **before the first piece of output has been
delivered**. After that an error ends the stream (`502 AI_STREAM_INTERRUPTED`, `partial: true`);
splicing a second provider's answer onto the first would be dishonest. A consumer that stops reading
releases the connection and any recovery probe.

Fail-over reduces dependence on any single model/provider but does not guarantee uninterrupted
service: all configured providers can be unavailable, quota-limited, or incompatible with a request.
Routing latency reflects observed service calls and is not a guarantee of future response time.

## 3. Health and circuit breakers (`HealthMonitor`, `CircuitBreaker`)
| outcome | effect |
|---|---|
| network / timeout / 5xx | counts toward the **provider** breaker (default: 5 in a row opens it for 30 s) |
| invalid answer | counts toward the **model** breaker (3 in a row) |
| rate limit | cools down that **model** for `Retry-After` (default 10 s); no breaker |
| quota / auth / region | trips the provider for 15 / 10 / 30 minutes |
| model not found | trips that model for 1 hour |
| bad request, context too long, unsupported, blocked, cancelled | no effect (about the request, not the provider) |

After a cooldown the breaker is **half-open**: exactly one probe request is allowed; success closes
it (recovery is recorded), failure re-opens it with a doubled cooldown (capped). Rolling-window stats
(15 min): success rate, timeouts, rate limits, quota failures, median latency, EWMA latency.
**State is in memory**: it resets on restart and is not shared between instances.

## 4. Verification (`verify.js`)
An answer is checked before it counts as a success. An empty answer, JSON requested but not valid
JSON (or the wrong top-level type), a call to an unknown tool, invalid tool arguments, or a missing
required tool argument is treated like a provider failure (retry, then fail over). Truncated answers
(`finishReason: length`) are returned as truncated. For streams, problems found after text was shown
are reported on `result.verification` instead of thrown. Full JSON-schema validation is **not**
implemented (no validator dependency yet).

## 5. Context handling (`fitContext.js`)
History is trimmed per candidate to the model's window (minus output reserve and a 10% estimate
safety margin). System messages are always kept; everything from the **latest user message onward is
protected** (so an agent loop's tool calls and results are never orphaned); older history is dropped
oldest-first and never starts mid-turn. `result.routing.context.trimmedMessages` says how much was
dropped. Conversation endpoints persist messages separately; see section 10.

## 6. Usage, cost and limits (`UsageService`, `AIUsage`)
One record per request (final outcome plus a compact record of every attempt; never prompt or
answer text): user, request id, task, provider, model, status, error kind, tokens, **usage source**
(`provider` or `estimated`), estimated cost and its source, duration, fallback flag, attempts.
Provider-reported numbers are never mixed with estimates; a half-reported record becomes a fully
labelled estimate. Cost is estimated **only from provider-published prices** (currently OpenRouter);
otherwise it is `unknown`, never zero. `actualCostUsd` stays null until a provider reports real spend.

Per-user limits (off by default): `AI_USER_DAILY_TOKEN_LIMIT`, `AI_USER_MONTHLY_TOKEN_LIMIT`,
`AI_USER_MONTHLY_SPEND_LIMIT_USD` (UTC windows). A warning is returned at 80%; at the limit the
request is refused with `429 USAGE_LIMIT_EXCEEDED` **before** any provider is called. Summaries
(day/month, by user/provider/model), history with cursor paging and deletion per user are available
on the usage service. Records expire after `AI_USAGE_RETENTION_DAYS` (default 365, 0 = keep) via a
TTL index applied at start-up.

Honest limits: spend counts only requests with a known price; checking happens before and recording
after a request, so concurrent requests can overshoot a limit slightly; we never claim to know a
provider's own remaining quota, only that we received 429/quota errors; a failed usage write is
logged and does not fail the user's request.

## 7. Errors the service returns
| code | status | meaning |
|---|---|---|
| `AI_CLARIFICATION_NEEDED` | 422 | the request was ambiguous or unsupported; the response asks for clarification |
| `USAGE_LIMIT_EXCEEDED` | 429 | per-user limit reached (details: limit, used, max, resetsAt) |
| `MODEL_SELECTION_FORBIDDEN` | 403 | manual model choice without authorisation |
| `AI_MODEL_NOT_FOUND` / `MODEL_NOT_SUITABLE` | 404 / 409 | manual model unknown / cannot serve this request |
| `NO_SUITABLE_MODEL` | 503 | no model qualifies (details: required capabilities, reasons, `temporary`, `retryAt`) |
| `AI_PROVIDERS_UNAVAILABLE` | 503 | everything failed or a budget ran out (details: reason, attempts) |
| `CONTENT_FILTERED` | 422 | the provider declined the content |
| `AI_STREAM_INTERRUPTED` | 502 | stream failed after partial output (`partial: true`) |
| `REQUEST_CANCELLED` | 499 | the caller cancelled |

## 8. Configuration
Environment: see `.env.example` (retries, backoff, total timeout, attempts, breaker, retention,
limits). Models file (`AI_MODELS_CONFIG_PATH`) adds:
```json
"routing": {
  "providerPriority": ["groq", "openrouter"],
  "modelPriority": ["groq:<model-id>"],
  "outputReserve": 1024,
  "weights": { "high": { "quality": 0.6 } }
}
```
Invalid values stop start-up with a precise message.

## 9. Known limitations / not verified
- Verified against fake providers over real HTTP only; **no live provider has been called**.
- Health state is per process and in memory; no active background probing (recovery uses real traffic).
- The task classifier is a heuristic and English-centric.
- Scoring weights are sensible defaults, not tuned on real traffic.
- Token counts used for planning are estimates (4 chars/token ASCII, 1 per other character).
- No provider quota/headroom awareness beyond 429/quota errors and Retry-After.
- Generic model-generated tool calls are validated and returned, not executed by `AiService`.
  Application-level web research and location/weather/nearby lookups use separate, explicit
  orchestrators; a model cannot use tool-call output to invoke arbitrary integrations.
- Chat model preflight does not execute arbitrary model-selected tools. Application routes decide
  from validated user intent which dedicated service may run, then pass evidence to the selected
  model only when synthesis is needed.
- Context trimming drops old messages; it does not summarise them.

## 10. Persistent conversations
Authenticated routes under `/api/v1/conversations` provide create/list/read/rename/delete, title and
message search, pin/archive/restore, and message edit/delete operations. Conversation and message records live in separate MongoDB
collections, with owner-scoped indexes and bounded cursor pagination. Reads and mutations always
filter by the authenticated user; an unknown or another user's conversation returns the same 404.

Assistant research citations are separately persisted as up to ten normalized HTTPS source records
on the assistant message. They are returned in history and are not appended to the response body.
For search-mode chat, pages from up to three distinct source domains are read through the configured
bounded website extractor; failures preserve the search snippets and are disclosed in the answer.
Older messages without source metadata remain valid.

`POST /:id/messages` accepts a text `content` field plus supported generation options. It stores the
user message before calling `AiService`, then stores the assistant response after success.
`POST /:id/stream` follows the same persistence flow while forwarding SSE text/tool events as soon
as they arrive; it saves the assistant message only after the stream completes. A provider failure
or client disconnect can therefore leave the user's message without an assistant message.
Conversation context currently includes at most the latest 40 stored messages; history retrieval
is paginated separately. Messages are text-only, limited to 32 KiB for user input and 256 KiB for
assistant output. Automatic retention and summarization are not implemented.
