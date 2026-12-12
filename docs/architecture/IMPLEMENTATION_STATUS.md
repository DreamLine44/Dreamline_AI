# Universal AI Implementation Status

_Last updated after Batch 3 (routing, reliability, usage, central AI service). Test counts below were measured, not assumed._

## Completed
- Express app/server separation; graceful shutdown on SIGTERM/SIGINT; clean exit (code 1) on
  uncaught exceptions and unhandled rejections
- Environment validation: numeric ranges, NODE_ENV, log level, explicit CORS origins,
  JWT secret strength (length, placeholder and repetition checks), production-required values
- MongoDB connection with bounded server selection (503 `DATABASE_UNAVAILABLE`, 15 s default,
  configurable); transient Atlas replica-set recovery allowed; database state is logged and shown
  by a live frontend readiness indicator
- Centralized error handling: no internal messages/stack in responses; body-parser errors map
  to proper 400/413/415; database errors map to 503
- Structured request logging (method, path without query, status, duration, request id, user id)
- Rate limiting: global; sign-up; login per IP+email (failures only); login per-IP ceiling
- Registration and login with bcrypt; unique-index-based duplicate handling (race-safe);
  timing equalisation for unknown emails; passwords capped at 72 bytes (no silent truncation)
- JWT access tokens: HS256 pinned, issuer/audience checked; every request re-checks the account
  in the database (disabled/deleted accounts rejected immediately; role from the database)
- Liveness and readiness (real database ping) endpoints
- Test foundation and `npm run check` (syntax check of every file)
- **AI provider layer (Batch 2)** - details in `AI_PROVIDERS.md`:
  - Adapters: Groq, Google Gemini, OpenRouter, Cloudflare Workers AI, generic OpenAI-compatible
    (Ollama/LM Studio/vLLM/OpenAI); shared OpenAI-dialect implementation, no duplicated logic
  - Common contract: validated request, normalized response/usage/tool calls, normalized error
    kinds with `retryable`/`fallbackEligible`/`retryAfterMs`, secret redaction, redirect refusal
  - Streaming (SSE) with cancellation, idle timeout, early-stop cleanup, mid-stream errors,
    truncation detection; one attempt per call (retry/fallback belongs to the router)
  - Model discovery per provider; model registry with status (never assumed), capability
    confidence (declared/configured/assumed), allow/block policy, operator config, defaults,
    trusted-capability replacement lookup
  - Provider registry with failure-isolated discovery; configuration validation; start-up
    wiring that never blocks on providers and stops loudly on invalid AI configuration
  - `scripts/ai-smoke.mjs` for controlled live checks
- **Routing, reliability and usage (Batch 3)** - details in `AI_ROUTING.md`:
  - `AiService`: single entry point (`generate` / `stream`) - limits, validation, task
    classification, routing, execution, verification, accounting, honest errors
  - `ModelRouter`: hard requirements (capabilities, adapter support, context, health, policy)
    separate from scoring (task fit, latency, reliability, cost, operator priority, user
    preference); trusted-vs-assumed capabilities; authorised manual selection (pinned)
  - `FallbackExecutor`: retries with exponential backoff + jitter, `Retry-After`, fail-over only to
    pre-validated compatible models, total deadline and attempt limits, streaming rule (no
    fail-over after output was delivered)
  - `HealthMonitor` + `CircuitBreaker`: provider/model breakers with half-open recovery probes,
    rate-limit cooldowns, quota/auth/region trips, rolling-window statistics (in memory)
  - Response verification, per-candidate context trimming that protects the live turn
  - Usage: `AIUsage` model, Mongo and in-memory stores (one tested contract), per-user daily /
    monthly token and spend limits with warnings, summaries, history, per-user deletion,
    retention (TTL) policy; provenance of usage and cost always recorded
  - Authenticated `POST /api/v1/ai/generate` and `POST /api/v1/ai/stream`; input fields are
    whitelisted and callers cannot pin a model or disable automatic fail-over. Streaming uses SSE
    and propagates client disconnect cancellation.
- **Persistent conversations**: MongoDB conversation/message collections, owner-scoped CRUD,
  paginated list/history, auto-title on first message, text generation and SSE streaming. AI
  context is limited to the latest 40 persisted messages.
- **Account activity tracking**: owner-scoped MongoDB records for plans/projects, user-controlled
  create/edit/status/delete flows, and up to 20 active items included as context per conversation.
- **Opt-in, intent-aware web research**: users can authorize one turn or enable a persistent
  per-account browser preference. Deterministic intent/freshness rules trigger web search for
  current facts or explicit online-source requests, while ordinary chat skips search. Tavily,
  Exa, and Brave are automatically round-robined when configured; errors and empty results fail
  over to the next provider. Quota/rate failures cool down for five minutes, auth failures for one
  hour, and transient failures for 30 seconds. Cooldowns are process-local. Search sends the
  current message and up to two recent user messages to the provider; a per-account 20/hour limit
  applies only to messages that actually call a research provider, so ordinary auto-search-eligible
  chat does not consume quota. Research-off current/explicit search requests receive an in-chat
  notice. Searches with no usable evidence cannot reach the AI model. Source links are shown only when requested;
  response metadata records provider and retrieval time, while provider publication dates are
  treated as unverified. User consent remains explicit; the persistent preference is off by default.
- **Internet Intelligence foundation (Phase 2)**: authenticated conversation routes call a
  provider-neutral `webSearch()` interface. Tavily, Exa, and Brave adapters are selected
  automatically among configured services; API clients may pin one provider, which disables
  fallback for that request. Provider identity and normalized, deduplicated HTTPS citations are
  validated before research reaches the AI. Available publication dates are retained as metadata.
  Search intent detection is deterministic and may miss ambiguous wording. Adapter requests are
  mocked in tests; no live provider call has been made in the current validation run.
- **Website extraction**: authenticated `POST /api/v1/research/extract` extracts a single
  user-selected public HTTPS page with Firecrawl or Jina Reader. PDF URLs prefer Jina; ordinary
  pages prefer Firecrawl and use Jina when Firecrawl is unconfigured. Markdown is capped at
  24,000 characters, provider caching is disabled, output metadata is allowlisted, and the source
  is labeled untrusted.
  Target hostnames are rejected if DNS resolves to loopback, private, link-local, or reserved IP
  ranges. Public live extraction was verified once with the configured key; no crawl was run.
  The endpoint is limited to five requests per account per hour. The conversation API can also
  explicitly or automatically request a single-page extraction when research is enabled. Extracted
  content is transient and not stored or sent to the chat model unless the user also opts into
  research for that turn. `FIRECRAWL_API_KEY` and `JINA_API_KEY` are optional and remain server-side;
  Jina can run without a key at a lower rate limit. Adapter and route tests use mocked responses.
  Firecrawl was live-checked previously; Jina Reader has not been live-verified. Multi-page crawl
  and autonomous deep-research selection are not implemented.
- **Provider evaluation (Phase 4)**: Exa adds an independent search index and Brave adds
  independent search plus LLM-context results. Configured search providers are automatically
  rotated, with cooldown-based fallback; Exa and Brave API keys are optional server-side
  configuration.
  Brave results are only used transiently and are not persisted as raw search results; confirm
  current provider pricing and terms before enabling billing or changing result retention. Its
  terms include restrictions on result retention/redistribution and AI model improvement, and
  require customer terms and end-user privacy notices/consent. Parallel was evaluated but not
  integrated because its search overlaps these providers and its Task API overlaps Tavily Research.
  Current pricing references and selection rationale are in the README's web research section.
- **Location (Phase 5)**: browser geolocation remains permission-gated. Chat shares only a fresh,
  timestamped, one-time reading. Nearby supports one-shot readings plus explicit foreground
  `watchPosition` tracking, pauses when the tab is hidden, estimates movement only from reliable
  successive fixes, and keeps at most 100 timestamped fixes in tab memory with deletion controls.
  Tracking/history are not persisted to browser storage or the server; no motion classification,
  background GPS, Wi-Fi scanning, BLE, Android, or iOS native adapter is implemented.
  Reverse geocoding defaults to an area-level lookup rounded to three decimal places (about a
  100 m grid); a separately disclosed opt-in can send unrounded coordinates to Nominatim for the
  best available address. Both modes use the public
  OpenStreetMap Nominatim service, follow its one-request-per-second application policy, and share
  a five-per-user hourly limit. Location-dependent web research requires the user to share a fresh
  device location and enable research; it reverse-geocodes before searching and uses only the
  resulting place label in the search query. “Where am I?” uses reverse geocoding before any web
  search and returns a deterministic street-level mapped result only when the device reports
  accuracy within ±100 m and the map includes a road; otherwise it returns an explicitly
  approximate area. The result is not independently verified against the physical building.
  Each location-aware chat question now requests a fresh high-accuracy fix even when persistent
  location sharing is off; each Nearby page geocode/place action also refreshes before calling its
  provider. Generic “what places are nearby/around me?” requests and specific categories use the
  existing OpenStreetMap nearby service; mapping
  results are bounded to 5 km, rate-limited to five chat lookups per user per hour, and may be
  incomplete. Opening status is not verified. Local weather prompts also use the existing
  OpenWeather integration when configured, carry provider observation time separately from
  retrieval time, and are limited to ten chat checks per user per hour.
  Weather, nearby, and geocoder calls are tested with mocked responses; no live provider call has
  been made. Public OpenStreetMap services are best-effort and unsuitable for high-volume use.
- **Browser voice (web capability only)**: browser speech recognition supports English/Spanish
  dictation, transcript review, and explicitly opted-in auto-send through the same authenticated
  conversation pipeline. On-device recognition is gated on browser `processLocally` and a ready
  language pack; local mode has no remote fallback. Optional continuous turns require local
  recognition and auto-send. A fixed command registry handles supported app actions, with explicit
  confirmation before location tracking. Browser Speech Synthesis supports available voices,
  rate/pitch/volume, language selection, and optional auto-play. Optional barge-in uses local Web
  Audio volume monitoring while speaking; it is best-effort, not a trained VAD model. Browser
  recognition may process audio externally; DreamLine does not receive raw audio through that
  legacy path. Voice turns use the same free-only model-routing policy as text chat. Free provider
  access may still have quotas, availability limits, or changing terms. Wake words,
  Whisper/faster-whisper, Piper/Kokoro, native Android/iOS adapters,
  and background voice execution remain unimplemented or unverified.
- **Asynchronous deep research (Phase 3)**: authenticated, owner-scoped task endpoints create
  Tavily Research tasks and retrieve status/results separately from ordinary Search. MongoDB stores
  idempotency keys, task state, reports, citations and reported credit usage. The API defaults to
  Tavily `mini`, limits new tasks to three per user per hour, and exposes safe provider failure
  codes. Choosing `pro` requires an explicit `confirmHighCost: true`; its current dynamic credit
  range is documented in the README and should be checked against the account before use. An
  owner-scoped, bounded cursor endpoint lists task summaries; each report is retrieved separately
  by its task ID. Search results without usable evidence do not reach the model; response source
  metadata includes provider and retrieval time while publication dates remain provider-reported.
  Live Tavily task creation/result retrieval has not been run in this environment.
- **Browser chat MVP**: same-origin sign-up/sign-in, authenticated chat shell, recent conversation
  list, new conversation on first message, and incremental SSE rendering.

## Test results
- Latest full `npm test` run: **413 passed, 0 failed**, including the configured MongoDB integration
  suites. `npm run check` passed **136/136** files.
- No live AI or research provider request was made in this validation run.
- Live provider discovery passed for Groq, Gemini, and OpenRouter.
- A tiny Groq generation and stream both passed. OpenRouter generation was rate-limited with HTTP
  429, so it remains provider-dependent.
- Live basic Tavily search and live single-page Firecrawl extraction passed against
  `example.com`/official website queries.
- Mutation check (Batch 3): 21 deliberate defects across executor, health, router, verification,
  limits, context fitting, error mapping and accounting. 18 were caught at once. The 3 survivors
  were examined: one was dead code (removed), one exposed a real weakness (context trimming only
  protected the last message, not an agent loop's tool calls; redesigned to protect the live turn),
  one was a test gap (deadline not tested on the move-to-next-candidate path; test added). All
  21, plus 5 follow-up mutants, are now caught.
- Defects found during the batch: the executor detached an injected clock from its object (NaN
  deadlines; fixed); the router penalised a whole provider because chat/streaming support was only
  inferred (fixed: exempt); one of my own tests swallowed assertion failures with `.catch` (found by
  review, rewritten); a test's arithmetic skipped the warning band (corrected)
- Earlier batches' mutation checks re-run on the final Batch 3 code: Batch 2 (12 provider defects)
  12/12 caught; Batch 1.5 (message leak, JWT algorithm pin) caught
- Live-server checks (Batch 3): server starts with the new wiring, the usage TTL index is applied to
  the live collection (30 days = 2,592,000 s), no secrets in the logged config, seven invalid
  AI/routing/retry settings each refuse to start (exit 1) with a clear message
- Earlier live-server checks (Batches 1.5 and 2): timing parity, throttling, outage + recovery,
  SIGTERM exit 0, crash exit 1, production secret checks, proxy handling, start-up with a provider
  that never answers, key absent from logs

## Partially completed
- Authentication: access tokens only (see Not implemented)
- Observability: structured request logs and health checks exist; no metrics, no audit log

## Not implemented
- Refresh-token rotation, logout/revocation, sessions, email verification, password recovery
- User preferences model
- Socket.IO events for AI; authenticated HTTP generate/stream endpoints exist
- Conversation summarisation/automatic retention, semantic or autonomous memory retrieval in the
  AI service, companion personality / system prompt; completed Deep Research reports are retained
  in an owner-scoped archive and are retrieved only when the user requests them
- Tool registry, permissions, approval workflow, tool *execution* (the service returns tool calls
  but never runs them); multi-agent orchestration
- Provider quota/headroom awareness beyond 429 errors; active background health probing; health
  state shared between instances; full JSON-schema validation of structured output
- Autonomous/background research, browser automation, isolated code execution, cloud OCR,
  broader audio/video features; on-demand image OCR runs on-device in the web client, with an OCR-only chat
  fallback when no image-capable provider model is available
- General-purpose persistent task queue, scheduling, integrations, Socket.IO (Deep Research alone
  stores its provider-backed task state and results)
- API documentation (OpenAPI), deployment documentation, backup/recovery guidance
- Mobile applications; richer web chat features (markdown and settings)

## Blocked / needs external credentials
- **Live provider verification**: selected smoke checks were run previously with configured keys.
  Groq generation/stream passed; OpenRouter was HTTP 429-limited. Jina Reader has not been live-
  verified; current changes were validated with mocked provider responses only.
- **Live web research verification**: Tavily Search and Firecrawl extraction each passed one basic
  live request previously. Jina Reader and end-to-end chat/Deep Research flows have not been
  live-verified in this continuation; run them only after reviewing provider limits and terms.
- **Live Tavily Deep Research verification**: task lifecycle is verified with mocked provider
  responses; no live task has been submitted. Tavily documents dynamic costs of 4-110 credits for
  `mini` and 15-250 credits for `pro`; use the account dashboard to verify current billing/limits.

## Needs additional testing
- Node 20 (engines floor) has not been exercised; development and tests ran on Node 22
- MongoDB versions other than 8.3.7; Atlas
- Behaviour under load and with multiple app instances

## Known limitations
- Routing/usage: see "Known limitations" in `AI_ROUTING.md` (heuristic task classifier, untuned
  weights, in-memory health, limits can be overshot by concurrent requests, spend counts only
  priced requests, context is trimmed not summarised).
- Conversations: text and consented image/text attachments are supported; attachments are sent
  transiently to the selected AI provider and raw content is not persisted. Embedded image metadata
  is not stripped. Only the latest 40 persisted messages enter AI context; user messages remain
  stored if generation fails or a stream is cancelled; automatic retention is not configured.
- Activities and research: the assistant can suggest tracking but cannot modify activities itself;
  activities are user-managed. Web search runs only after a one-shot or persistent user opt-in.
  Freshness/intent detection is rule-based and may miss ambiguous requests. Search provider
  rotation and cooldown state are process-local; a failed provider's quota can still be spent before
  failover, and a turn may consume quota from multiple providers. The complete in-app research flow
  still needs live verification.
- Provider layer: see "Known limitations / not verified" in `AI_PROVIDERS.md` (notably: Groq and
  Cloudflare stream usage may read `unavailable`; Cloudflare model metadata is sparse; Gemini
  `json_schema` and remote image URLs are not supported; many capabilities are only `assumed` until
  the operator declares them).
- Registration reveals whether an email is already registered (409). Fixing this properly needs
  email verification, which is not built yet.
- Rate-limit counters are in memory: they reset on restart and are not shared between instances
  (a shared store such as Redis will be needed when running more than one instance).
- During a login lockout the correct password is also refused until the window ends. Limits are
  keyed on IP+email; IPv6 clients can rotate addresses inside their own range to dodge the limit.
- Password rules are length-only; no breached-password check.
- Access tokens cannot be revoked before they expire (accounts can be disabled, which blocks them).
- Logs contain client IP addresses.
- Invalid configuration at start-up prints a Node stack trace before exiting.
- Readiness adds one database round trip per probe.

## Release gate
Do not begin frontend development until the backend capabilities required by the approved
product scope are implemented, integrated, documented and tested.
