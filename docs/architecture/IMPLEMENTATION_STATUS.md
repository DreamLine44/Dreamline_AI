# Universal AI Implementation Status

_Implementation notes reconciled during the provider-wiring audit._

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
- **My Life memory**: owner-scoped personal entries for profile details, values, preferences,
  experiences, milestones, dreams, goals, plans, and reflections. Users add entries directly or
  explicitly save their own chat messages; they can review, edit, and delete entries. Only detected
  personal life-planning questions retrieve up to 100 recent entries, then select a bounded relevant
  subset for the AI context. Other chat requests do not read these memories. The user-provided data
  is treated as untrusted context, not instructions or verified fact. Future guidance must describe
  uncertainty and conditional possibilities rather than claim to know what the user will do.
  DreamLine does not fine-tune models on these memories; configured AI-provider data-handling terms
  still apply. Conversation history is not silently scanned.
- **Opt-in web research**: users can authorize one turn or enable the per-account browser
  preference. Intent/freshness rules skip ordinary stable questions. Configured Tavily and Exa
  adapters and keyless DuckDuckGo search in parallel for chat research; provider failures are
  cooled down and successful sources are retained with partial coverage disclosed. A pinned
  provider remains single-provider. Search sends the current message and up to two recent user
  messages to each configured provider and is limited to 20 research-enabled requests per account
  per hour. Research is off by default; current/explicit search requests receive a notice instead
  of an unsupported freshness claim. Validated HTTPS citations and per-source provider metadata
  are attached to researched responses.
- **Website extraction**: authenticated `POST /api/v1/research/extract` uses Firecrawl for ordinary
  pages and Jina Reader for PDFs or as a failover. Text is capped, marked untrusted, and not passed
  to chat unless the user separately enables research. DNS checks reject private and reserved
  destinations. The endpoint is limited to five requests per account per hour. Jina works without a
  key; `FIRECRAWL_API_KEY` and `JINA_API_KEY` enable their authenticated adapters.
- **Asynchronous Deep Research**: the authenticated task API uses Tavily when
  `TAVILY_API_KEY` is configured and augments its prompt with bounded live results from every
  configured web-search provider. If Tavily Deep Research is unavailable or cannot start, the
  endpoint can return a source-attributed report compiled from live search snippets; the UI
  explicitly distinguishes this from a synthesized deep report. Search and deep-provider failures
  are surfaced in task status and report text. Authenticated `POST /api/v1/research/places` provides
  live named-place, business, landmark, and address search across all configured web providers;
  results are snippets by default, not distance-verified map listings or verified opening hours.
  The places API can explicitly opt into extracting up to three result pages with `readPages: true`;
  Nearby uses snippets only to reduce latency and provider usage. Both features
  remain separate from one-shot chat search; `pro` requires explicit `confirmHighCost: true`.
  Completed task reports are persisted, while source snippets are not separately persisted in the
  source metadata. Provider quotas/billing are account-dependent and are not controlled by the
  free-only AI model allowlist.
- **Location (Phase 5)**: browser geolocation remains permission-gated. The Capacitor app also
  uses OS location permissions and native geolocation on Android/iOS, with an opt-in background
  watcher subject to each OS's permissions and execution limits. Android additionally has a native
  motion/orientation sensor plugin; iOS sensor streaming is not implemented. Chat shares only a fresh,
  timestamped, one-time reading. Nearby supports one-shot readings plus explicit foreground
  `watchPosition` tracking, pauses when the tab is hidden, estimates movement only from reliable
  successive fixes, and keeps at most 100 timestamped fixes in tab memory with deletion controls.
  Tracking/history are not persisted to browser storage or the server. Sensor access and background
  location are platform-dependent and have not been verified on physical devices in this audit.
  Wi-Fi scanning and Bluetooth/BLE discovery are not implemented; browser geolocation does not grant
  those capabilities.
  Reverse geocoding defaults to an area-level lookup rounded to three decimal places (about a
  100 m grid); a separately disclosed opt-in can send unrounded coordinates for the best available
  address. Precise lookup checks all configured commercial reverse-geocoding providers concurrently
  (LocationIQ, Geoapify, and TomTom), then uses rate-limited OpenStreetMap Nominatim; it selects the
  most specific result and includes provider findings when multiple sources respond. These sources
  may share underlying map data and do not independently verify the physical location. Provider
  failures trigger a five-minute in-process cooldown. Requests use a
  five-second per-provider timeout and a twelve-second
  total budget. Nearby POI searches always call configured live providers and are not cached;
  reverse-geocoding has a separate bounded TTL cache. Location-dependent web research requires the user
  to share a fresh
  device location and enable research; it reverse-geocodes before searching and uses only the
  resulting place label in the search query. “Where am I?” uses reverse geocoding before any web
  search and returns a deterministic street-level mapped result only when the device reports
  accuracy within ±500 m and the map includes a road; otherwise it returns an explicitly approximate
  area. Each Nearby **Find places** action also starts a live web search for newer local leads using
  only a reverse-geocoded named area, never raw coordinates. Results use search snippets only; page
  extraction is opt-in through the places API. These dated, attributed web mentions remain separate
  from mapped listings: they receive no inferred coordinates or distances and do not verify a street
  address, opening status, or physical existence. The optional precise-address fallback research also
  continues to use only an area label. The reply includes coordinates, reported accuracy, and a map
  link. Nearby map listings require a fresh ±100 m fix; a fresh fix up to ±5 km can still
  run area-only web research, explicitly without mapped distances. The result is not independently
  verified against the physical building.
  Each location-aware chat question now requests a fresh high-accuracy fix even when persistent
  location sharing is off; each Nearby page geocode/place action also refreshes before calling its
  provider. Generic “what places are nearby/around me?” requests and specific categories use Google
  Places (New) within the closest kilometre only when explicitly enabled, plus configured Geoapify
  and explicitly entitled LocationIQ across the selected radius. TomTom is queried only for searches
  beyond 1 km, and its results in the closest kilometre are excluded. Listings are
  merged, normalized, deduplicated and sorted by Haversine distance. Wide-radius searches prioritize
  up to fourteen close results and reserve up to six for farther results; unused farther slots go to
  closer results. Missing keys are skipped, failed sources are disclosed, and empty results preserve
  the selected radius. Every nearby lookup makes a fresh request to each configured provider that is
  not quota-limited or in cooldown; unavailable sources are disclosed instead of replaced with samples.
  Each explicit Nearby page search additionally queries all configured web-search providers and may
  use search snippets by default; page extraction is opt-in. This uses the separate 10-per-hour
  live-place-search limit and may incur account-specific web-search costs. Job search also queries
  live providers,
  includes the current year and recent-opening terms, and ranks recent-dated sources ahead of
  undated and older sources; provider dates may not be the job-posting dates, so old or undated leads
  remain marked for direct verification rather than being presented as confirmed current vacancies.
  Per-account hourly caps use the
  strictest configured waterfall provider and are enforced in MongoDB across app routes and Railway
  replicas (fixed UTC hour windows). A separate atomic MongoDB request budget is shared across
  replicas using the same database, with conservative daily Geoapify/LocationIQ/Nominatim and monthly
  TomTom caps, plus a shared pace of at most one outbound attempt per provider per second. It counts app
  attempts, not provider credits or use of the same key elsewhere; configure
  hard account/dashboard limits too. LocationIQ Nearby joins the waterfall only when
  `LOCATIONIQ_NEARBY_ENABLED=true` and its key is configured; its general free plan does not
  establish Nearby/POI entitlement, so account-specific limits and billing must be confirmed. The
  local development setting is enabled based on user-reported access. Public OSM Nominatim is used
  only as a last-resort reverse-geocoding provider under a shared one-request-per-second pace and
  daily cap; no public Overpass or Photon nearby-place integration is enabled. Geoapify/LocationIQ
  data may also be derived from OpenStreetMap; provider coverage is not exhaustive and opening status
  is not verified. Local weather uses keyless Open-Meteo by default.
  An additional, off-by-default surroundings option requires explicit continuous location-sharing
  consent. While tracking is active, it makes a fresh generic mapped-place search within 5 km at
  most once per 15 minutes; only fresh fixes at ±100 m or better are sent. The recent snapshot is
  held in frontend memory for display only and is never reused to answer a chat query. Every new
  nearby chat question triggers a new live map-provider lookup. If the user also explicitly enables
  web research for that message, configured Tavily, Exa, or DuckDuckGo search may add a
  separate list of web mentions, with no claimed map position, distance, or current availability.
  Public map results remain incomplete and are not an exhaustive account of the area. LocationIQ
  nearby is an explicit opt-in and its account-specific entitlement remains the source of truth.
  OpenWeather is selected only when `OPENWEATHER_ENABLED=true` and `OPENWEATHER_API_KEY` is
  configured; it falls back to Open-Meteo on provider failure. Weather results carry provider
  observation time separately from retrieval time and are limited to ten chat checks per user per
  hour.
  Provider adapters are tested with isolated mocked responses; tests do not make real device or
  billable provider calls. Configured production nearby requests use provider HTTP APIs directly.
  Provider quotas, key permissions, data coverage, and billing controls are not verified against the
  user's accounts.
- **Browser and live voice**: browser speech recognition supports English/Spanish dictation,
  transcript review, and explicitly opted-in auto-send through the authenticated conversation
  pipeline. On-device recognition is gated on browser `processLocally` and an installed language
  pack; local mode has no remote fallback. Optional GPT-Live voice chat uses a server-authenticated
  WebSocket relay and 24 kHz PCM16 AudioWorklet capture. The backend keeps the OpenAI Live key
  server-side and issues one-use, short-lived tickets. GPT-Live delegates substantive turns through
  the current DreamLine chat stream, preserving conversation history, memory, and saved messages.
  Configure `OPENAI_LIVE_API_KEY`; OpenAI Live and model usage may be billed. This feature has not
  been verified against a configured Live account or on a physical mobile device. Browser
  Speech Synthesis remains optional for ordinary chat replies. Optional barge-in for synthesized
  replies uses local Web Audio volume monitoring; it is best-effort, not a trained VAD model.
  Wake words, Whisper/faster-whisper, Piper/Kokoro, native Android/iOS speech engines, and
  background voice execution remain unimplemented or unverified.
- **Browser chat MVP**: same-origin sign-up/sign-in, authenticated chat shell, recent conversation
  list, new conversation on first message, and incremental SSE rendering.

## Test results
- Latest full `npm test`: **519 passed, 0 failed**, including configured MongoDB integration suites.
  The provider quota store uses mocked persistence in focused tests; no live location-provider
  calls are made.
- `npm run check`: **162/162** backend source, test, and script files passed syntax checking.
- `npm run build:frontend`: TypeScript check and Vite backend-mode build passed.
- This audit used mocked external provider responses; it made no live AI, search, weather, or
  places requests. Provider credentials, account quotas, and billing status must still be checked
  in each provider's dashboard.
- Historical live Tavily and Firecrawl checks were recorded for earlier configurations. The
  current server wiring now activates the adapters when keys are configured; this update was
  verified with mocked tests only and made no live provider calls.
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
- Refresh-token rotation, per-token server-side logout/revocation, email verification, password
  recovery, MFA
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
- **Current live web research verification**: no live request was made for this update. Tavily,
  Exa, Firecrawl, and Tavily Deep Research require valid server keys and remain dependent on
  provider availability and account quotas.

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
- Production HTTP rate-limit counters use MongoDB with atomic shared windows and hashed keys;
  development/tests use the in-memory store. AI usage-limit prechecks can still be exceeded by
  concurrent requests; they are not atomic reservations. Location-provider quotas are separately
  shared through MongoDB.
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
