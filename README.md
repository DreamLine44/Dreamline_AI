# Universal AI

Universal AI is being built as a web-first intelligent personal operating system:
a conversational companion combined with an authorized tool-using assistant.

## Current delivery

**Batch 1 (backend foundation) + Batch 1.5 (hardening) + Batch 2 (AI provider layer) + Batch 3 (routing, reliability, usage, central AI service).** What exists and works:

- Express app / HTTP server separation, graceful shutdown, crash handlers
- validated environment configuration (bad or placeholder values stop start-up)
- MongoDB connection with fail-fast behaviour when the database is unreachable
- structured JSON request logging (no query strings, no credentials)
- centralized error handling that never leaks internal details to clients
- security headers, explicit-origin CORS, request-size limits
- layered rate limiting (global, per-IP+email login, per-IP login ceiling, sign-up)
- user registration and login, bcrypt password hashing
- short-lived JWT access tokens (HS256 pinned) checked against the database on every request
- health (liveness) and readiness (real database ping) endpoints
- **AI provider layer**: Groq, Gemini, OpenRouter, UnoRouter, Cloudflare Workers AI
  and generic OpenAI-compatible adapters; normalized requests, responses, streaming and errors;
  model discovery, model registry with capability confidence and allow/block policy
  (see `docs/architecture/AI_PROVIDERS.md`)
- **Central AI service and authenticated HTTP API**: capability-aware model selection and scoring,
  retries with backoff, circuit breakers, cross-provider fail-over, answer verification, context
  fitting, per-user usage limits and usage/cost records (see `docs/architecture/AI_ROUTING.md`)
- **Persistent conversations**: authenticated, owner-scoped conversation CRUD; message history and
  AI turns persist in MongoDB. Messages can be edited/deleted, conversations can be searched by
  title or content, and pinned or archived with restore support. A streaming endpoint sends text as
  it is generated.
- **Web chat**: sign up or sign in from the browser, then chat immediately; conversations are
  created automatically and previous chats are available in the sidebar.
- **Browser voice**: speech input/output uses browser and operating-system capabilities. On-device
  speech recognition is available only in supported browsers with a downloaded language pack;
  other browser recognition may process audio remotely. Voice responses use the same free-only
  model routing policy as text chat.
- **Chat attachments**: attach PNG, JPEG, WEBP, or GIF images and supported text/source files for
  analysis. Image requests require an available vision-capable model. Each send requires
  confirmation before file contents (including embedded image metadata) go to the configured AI
  provider; raw attachment contents are not saved in conversation history.
- **Image generation**: request an image from an eligible free UnoRouter model. The prompt is sent
  only after confirmation, requests are limited to three per minute, and generated images are
  shown for the current page session rather than saved to conversation history. A free image-
  generation model must be available to the configured API key; UnoRouter’s live image-generation
  request contract has not yet been verified.
- **Account activity tracking**: save plans and projects, update their status, and let DreamLine AI
  use active tracked items as context in future conversations. Activities are owner-scoped in
  MongoDB; the user controls when items are added, edited, completed, or deleted.
- **Web research**: use **Research next message** for one-time consent, or enable the per-account
  **Auto-search when useful** preference. Automatic mode searches for current facts or explicit
  requests for online evidence, but skips greetings and ordinary stable/general questions. It
  rotates across configured Tavily, Exa, and Brave providers and fails over on provider errors or
  empty results; provider-specific cooldowns reduce repeated calls to quota-limited or unavailable
  services. The preference is stored in this browser for the signed-in account and is off by default.
  Requests to summarize/read one explicitly linked HTTPS page are routed to page extraction; PDF
  URLs prefer Jina Reader and other pages prefer Firecrawl, using Jina when Firecrawl is
  unconfigured.
  API clients can set `researchMode` to `search` or `extract`, and may pin a provider with
  `researchProvider` for search mode. Up to five deduplicated HTTPS sources, bounded snippets, and
  available publication dates are passed to the configured AI provider. Response metadata records the research provider
  and retrieval time; provider publication dates are reported as unverified metadata. Sources
  without usable snippets are rejected before AI generation. Up to five validated HTTPS source
  links are saved separately with each researched assistant message and displayed in a collapsible
  source list; they are not appended to the answer text. Detected
  current-affairs or explicit online-search requests receive a clear in-chat notice when research is
  off; they are not sent to the AI to guess. A search with no usable evidence also cannot reach the
  AI model. Provider-using chat research is limited to 20 requests per account per hour and requires
  at least one configured search provider key. Auto-search on ordinary messages does not consume
  this quota. Rotation spreads requests but does not guarantee a provider's
  monthly budget; a fallback turn may consume quota from more than one provider.
- Web search uses a provider-neutral backend interface with Tavily as the initial rotation
  preference, Exa for independent search, and Brave Search for independent-index LLM Context
  results. Keys remain
  server-side and are configured with `TAVILY_API_KEY`, `EXA_API_KEY`, and
  `BRAVE_SEARCH_API_KEY`.
- **On-demand website extraction**: signed-in users can request one public HTTPS page as bounded
  Markdown through Firecrawl or Jina Reader. PDF URLs prefer Jina Reader; ordinary pages prefer
  Firecrawl, and use Jina when Firecrawl is unconfigured. Results are not stored by DreamLine AI;
  both providers receive no-cache and do-not-track signals. Extracted page text is untrusted data
  and is not automatically sent to the chat model.
- automated tests (see Tests)

The full product is **not complete yet**. General-purpose memory, agents, autonomous research,
browser automation, coding sandbox, broader vision workflows, and integrations remain planned.
See `docs/architecture/IMPLEMENTATION_STATUS.md` for current capabilities and limitations.

## Requirements

- Node.js 20+ (developed and tested on Node 22)
- MongoDB (tested against 8.3; local or Atlas)

## Setup

```bash
npm install
cp .env.example .env
```

For development, the app also loads `.env.development.local` before `.env.local` and `.env`.
Shell/process environment variables take precedence over every file. Keep local `.env*` files
out of source control and use a disposable test database for `MONGODB_TEST_URI`.

Set `MONGODB_URI` and generate a real `JWT_ACCESS_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

The app refuses to start if the secret is missing in production, shorter than 32 characters,
repetitive, or still looks like a placeholder. Then run:

```bash
npm run dev
```

The bundled `ai-models.free-only.json` policy allows free model candidates only. This avoids
selecting known paid models, but providers' free access can have quotas, availability limits, or
terms that change; configure only providers whose free access you have confirmed. Browser speech
recognition is not guaranteed to be on-device unless Settings reports local recognition available.

To build the React frontend, first install its dependencies once with
`npm --prefix ../Dreamline-AI_Frontend ci`, then run `npm run build:frontend`. The build is written
to `public/react/`, which Express serves at the site root ahead of the legacy HTML files. Until a
React build exists, Express continues to serve the legacy interface. `npm run typecheck:frontend`
runs the frontend TypeScript check.

For production, the backend can be deployed separately on Railway and the frontend on Vercel.
Use Node.js 20.19 or newer for the backend; the frontend build requires Node.js 24 or newer.
Railway uses `railway.json`, runs `npm ci` during the Nixpacks install phase, runs `npm run check`
as the build phase, starts with `npm start`, and checks
`/api/v1/health/ready`. Set `NODE_ENV=production`, `MONGODB_URI`, a generated `JWT_ACCESS_SECRET`,
`CLIENT_ORIGIN` to the exact Vercel origin, and `TRUST_PROXY=1` in Railway. Production startup
refuses to run without explicit `CLIENT_ORIGIN` and `TRUST_PROXY` values. Set Vercel's build-time
`VITE_API_BASE_URL` to
`https://<railway-domain>/api/v1`; the frontend has no backend secrets. See the frontend README for
the Vercel configuration, PWA behavior, and Capacitor build requirements.

After the first deploy, run `npm run smoke:deployment -- https://<railway-domain> https://<vercel-domain>`
from the backend repository. The optional Vercel origin argument verifies both health endpoints and
the credentialed CORS preflight.

The API runs at `http://localhost:5000` by default. After building, open
`http://localhost:5000` to use the React application. Sign up or sign in once; the frontend keeps
the access token in the current browser tab and manages conversation IDs and streaming requests.
In chat, use **Attach files** to include up to four supported image, text, or source files in a
message (4 MiB each, 10 MiB total; text files are limited to 256 KiB each). PDF and DOCX parsing
are not supported. Each send requires confirmation before the selected model provider receives
the file contents; only attachment names are saved in conversation history.
Use **Generate image** to submit the prompt in the message box to an eligible free UnoRouter image
model. Confirm before sending; generated results are temporary and are not saved to chat history.
Set `UNOROUTER_API_KEY` in the server environment (and keep the default
`UNOROUTER_BASE_URL=https://api.unorouter.com/v1`) to enable UnoRouter. Image understanding is
routed only to models whose provider metadata declares vision support and whose adapter accepts
images; eligible free UnoRouter vision models are one supported option. Remove sensitive image
metadata such as embedded location before attaching if you do not want it sent to the provider.

Use **Audit a project** to upload one ZIP or source file. Each upload requires confirmation
before eligible source is sent to the configured AI provider. The API does not execute uploaded
code and returns a ZIP containing the original project, exact safe patches, and a file-by-file
coverage/findings report. This is an AI-assisted review, not a guarantee of perfect fixes; inspect
the returned changes and run your own tests before using them.

## Endpoints

- `GET /api/v1/health` - liveness
- `GET /api/v1/health/ready` - readiness (pings MongoDB; 503 if unreachable)
- `POST /api/v1/auth/register` - create account (password: 10 characters minimum, 72 bytes maximum)
- `POST /api/v1/auth/login` - sign in
- `GET /api/v1/auth/me` - current authenticated account
- `POST /api/v1/ai/generate` - authenticated AI response with automatic model/provider fail-over
- `POST /api/v1/ai/images/generate` - authenticated image generation (`{ "prompt": "...", "size": "1024x1024" }`); limited to three requests per minute and eligible free UnoRouter models
- `POST /api/v1/ai/stream` - authenticated AI response as server-sent events (SSE)
- `POST /api/v1/conversations` - create a conversation (optional `title`)
- `GET /api/v1/conversations` - list the current user's conversations (`limit` 1-50, `before` cursor)
- `GET /api/v1/conversations/search?q=...` - search active conversation titles and messages
- `GET /api/v1/conversations?archived=true` - list archived conversations
- `GET /api/v1/conversations/:id` - read a conversation and paginated messages (`limit` 1-100,
  `before` message sequence)
- `PATCH /api/v1/conversations/:id` - rename a conversation (`{ "title": "..." }`)
- `PATCH /api/v1/conversations/:id/flags` - pin or archive/restore a conversation
- `PATCH /api/v1/conversations/:id/messages/:messageId` - edit an owned user message
- `DELETE /api/v1/conversations/:id/messages/:messageId` - delete an owned conversation message
- `DELETE /api/v1/conversations/:id` - delete a conversation and its messages
- `POST /api/v1/conversations/:id/messages` - save a user message and generate/persist an answer
- `POST /api/v1/conversations/:id/stream` - same AI turn over SSE, delivering text incrementally
- `GET /api/v1/activities` - list the signed-in user's tracked activities
- `POST /api/v1/activities` - create an activity (`title`, optional `notes` and `status`)
- `PATCH /api/v1/activities/:id` - edit an activity or change its status
- `DELETE /api/v1/activities/:id` - delete an activity
- `GET /api/v1/research/status` - check which search providers are configured
- `POST /api/v1/research/extract` - extract one page (`{ "url": "https://..." }`); authenticated
  and limited to five pages per account per hour; Jina Reader works without a key at a lower rate
  limit, and `JINA_API_KEY` is optional for higher limits; Firecrawl requires `FIRECRAWL_API_KEY`
- `POST /api/v1/location/reverse-geocode` - return an approximate area by default; clients may set
  `"precise": true` after separate user consent to send unrounded coordinates for the best
  provider-supplied address; no provider key required
- `POST /api/v1/location/forecast` - return up to eight bounded 3-hour OpenWeather periods;
  requires explicit location sharing and `OPENWEATHER_API_KEY`
- `POST /api/v1/location/weather` - fetch current weather for coordinates explicitly shared by
  the signed-in user; requires `OPENWEATHER_API_KEY`
- `POST /api/v1/location/nearby` - search supported nearby categories using an explicitly shared
  device fix, accuracy, and timestamp; requires a fix no older than two minutes and no worse than
  ±100 m; uses OpenStreetMap Overpass with a category- and bounding-box-filtered Photon fallback
  when Overpass is unavailable. Results are OSM listings and may be incomplete or outdated.
- `GET /api/v1/location/nearby-provider` - report whether nearby searches use public OpenStreetMap
  or the explicitly enabled Google Places provider; never returns API key material
- `POST /api/v1/research/tasks` - start authenticated Tavily Deep Research (requires a unique
  `Idempotency-Key`; body `{ "input": "...", "model": "mini" }`, model defaults to `mini`;
  `model: "pro"` additionally requires `confirmHighCost: true`)
- `GET /api/v1/research/tasks?limit=20&before=<task-id>` - list your recent research task
  summaries (limit 1-50; report bodies are omitted); use `nextBefore` as the next-page cursor
- `GET /api/v1/research/tasks/:taskId` - retrieve the current status or completed report
- `POST /api/v1/projects/audit` - multipart form with `project` file and
  `confirmProviderProcessing=true`; authenticated, returns a patched ZIP

Protected endpoints expect `Authorization: Bearer <access-token>`.

All responses use one envelope: `{ success, data }` or `{ success: false, error: { code, message }, requestId }`.
AI request bodies use `messages` plus optional generation fields (`tools`, `toolChoice`,
`responseFormat`, `maxOutputTokens`, `temperature`, `topP`, `stop`, `seed`, `task`). They cannot
pin a provider/model or disable fallback: the router selects eligible models, prioritizes observed
latency and reliability, and places the best candidate from each provider before secondary models
from an already represented provider. Streaming emits `text`, `tool_call`, `done`, and (if a
failure occurs after streaming begins) `error` SSE events. Provider outages, quotas, and rate
limits can still affect availability; fallback improves resilience but cannot guarantee uptime.
Conversation message bodies use `{ "content": "..." }` (up to 32 KiB). Up to the latest 40
messages are supplied as context for each AI turn. With explicit provider-processing consent,
messages may include PNG, JPEG, WEBP, or GIF images and supported UTF-8 text/source files;
attachment contents are sent transiently to the selected provider and are not persisted with chat
history. Attachment names are retained as labels. See the attachment privacy and size limits above.
Up to 20 active account activities are also supplied as context; activity names and notes are sent
to the configured AI provider with the chat request. The assistant may suggest tracking a plan, but
it does not save or change activities without the user's action in the tracker.
Set `"research": true` on a conversation message or stream request to request Tavily search or
single-page extraction for that message; omit it or set it to `false` for ordinary chat. API
clients may select Exa or Brave for search mode. The web UI provides this as a
one-message toggle.
Conversation generation may include a one-time `locationContext` with numeric `latitude`,
`longitude`, device-reported `accuracy`, and an ISO `timestamp`. The server rejects stale readings
and sends the context to the AI provider for that request only; it is not stored as coordinates in
conversation history. A “where am I?” chat request uses the reverse-geocoder first and returns its
best mapped street-level result only when the shared fix reports accuracy within ±100 m; otherwise
it returns an explicitly approximate area. That lookup is deterministic and does not go through web
search or the AI model. For other local web research, the user must share a fresh location and enable
research; DreamLine reverse-geocodes before searching and uses the resulting place label as context.
Device coordinates are not sent to the web-search provider. The backend never reads device sensors
or satellite signals. Location acquisition happens in the frontend: browsers use the Geolocation API,
and the Capacitor app uses the platform location plugin after OS permission. Android's plugin
includes Google Play Services location support; the operating system may combine satellite/GNSS,
Wi-Fi, cellular, and other permitted signals. DreamLine does not directly control satellites, scan
Wi-Fi access points, or expose router/device identifiers. Reported accuracy varies and does not
guarantee a precise street address. The optional Google Maps directions link sends
selected-place coordinates to Google only if clicked. When Google Places is explicitly enabled,
nearby searches also send the shared device coordinates to Google. Browser location tracking uses `watchPosition` only after
the user starts it on the Nearby page; it pauses when the tab is hidden and does not run in the
background. Native location tracking is also subject to OS permission, background limits, and battery
policy. The recent history is bounded, held in tab memory only, and can be deleted. No raw Wi-Fi
scan, BLE discovery, or network traffic access is implemented.
An optional **Weather now** action makes a separate request only after the user clicks it.
The server rounds coordinates to two decimal places before sending them to OpenWeather and does
not save the coordinates or weather result. Add `OPENWEATHER_API_KEY` to the server environment;
the key stays server-side. Check [OpenWeather API documentation](https://openweathermap.org/api/current)
and [pricing](https://openweathermap.org/price) for current limits, terms, and possible charges.
Reverse geocoding is a separate, authenticated endpoint. Its default area lookup rounds coordinates
to three decimals (about a 100 m grid) before requesting the public OpenStreetMap Nominatim service.
A distinct precise
lookup option sends unrounded coordinates, may return street-level data when present, and is
disclosed before use; it cannot guarantee an exact address. Both modes require a user action, share
a five-request-per-account-per-hour limit, and enforce a one-request-per-second application limit
in each server process. OpenStreetMap attribution is included. This public service is
capacity-limited, best-effort, and not suitable for high-volume or multi-instance deployment without
a shared rate limiter or a different provider. Review the
[Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/) before enabling
the feature for users.
Nearby search is another separate action: select pharmacies, food, groceries, fuel, healthcare,
hotels and lodging, banks, ATMs, shopping centres, parks, public transport, or post offices, choose
a radius (500 m to 5 km), then click **Find places**. Searches require an actual browser/device fix
no older than two minutes and with reported uncertainty of ±100 m or better. The server enforces
the same checks for both chat and the Nearby page; it will not substitute IP location. This is a
practical quality threshold, not a guarantee of exact GPS coordinates. The browser may combine GPS,
Wi-Fi, or cellular signals, and the app cannot force a more accurate fix.

By default, the server uses public OpenStreetMap Overpass (free, no key); coordinates are sent to
that provider rounded to five decimal places, and nearby results are discarded after the response.
The query retrieves available matches within the chosen radius, sorts by straight-line distance,
and returns up to twenty nearest named listings (or fewer when the provider has fewer results).
Searches are limited to five per account per hour.
Transient Overpass failures try a secondary public instance and then Photon, with results checked
against the requested category and radius. These public services are best-effort and coverage may
be incomplete.

Google Places (New) is an optional alternative for business listings. It remains disabled unless
both `GOOGLE_PLACES_ENABLED=true` and `GOOGLE_PLACES_API_KEY` are set in the backend environment.
When enabled, it replaces OpenStreetMap for nearby searches; Google results are sorted nearest-first
and show Google Maps links/attribution. Each search sends the user's device coordinates to Google.
The API requires a Google Cloud project, Places API (New), billing, and may incur charges. Restrict
the key to Places API and your server, and set project quotas/budget alerts before enabling it.
Check Google's [current pricing](https://mapsplatform.google.com/pricing/) and
[Nearby Search documentation](https://developers.google.com/maps/documentation/places/web-service/nearby-search)
first. Do not put this key in the frontend. Google listings are displayed live but are not stored in
conversation history; after reload, the history shows a notice to run the lookup again. The app does
not combine Google and OpenStreetMap business data in one result set.

Nearby listings in both providers are ordered by approximate straight-line distance, not road or
walking distance. Directions open Google Maps; tapping a link sends the selected place to Google.
Google Maps attribution is shown when its search is enabled. OpenStreetMap attribution is shown
when that provider is used; its data is available under the
[Open Database License](https://www.openstreetmap.org/copyright). Results can be incomplete or
outdated and do not prove a business is operating or open. Area lookup requires accuracy within
5 km, precise address lookup requires accuracy within 100 m, and weather/reverse-geocoding requests
use coarser two-decimal rounding (about 1 km).

Chat requests for a specific nearby place use mapped results directly rather than asking a language
model to invent or rank place names from general web snippets. If the device fix is stale or its
uncertainty exceeds ±100 m, the app explains the limitation and does not search. The compass/heading
sensor is not needed to calculate nearby places; the app sorts mapped listings from the current
coordinate fix. No location is requested unless the user chooses **Share location** or starts
tracking first.
Streaming improves time-to-first-output; total generation time still depends on the selected
provider/model.

The web composer provides click-to-start speech dictation through the browser's
`SpeechRecognition`/`webkitSpeechRecognition` implementation. Browser recognition may process
audio remotely under the browser provider's terms; DreamLine receives the recognized text, not the
microphone recording. Where a browser exposes `processLocally`, the user can check/install its
English or Spanish language pack and select on-device recognition. Local mode fails closed: it does
not fall back to remote recognition. Dictation is reviewed by default; automatic sending is an
explicit preference.

Optional local continuous voice conversation requires on-device recognition, automatic sending, and
spoken replies; users start and stop the session explicitly. It continues through the existing
authenticated conversation, context, research, and location paths, but is turn-based rather than a
full-duplex streaming audio session. A fixed voice-action registry handles supported app actions;
location tracking requires explicit confirmation. Browser `SpeechSynthesis` supports available system voices, English/Spanish language,
speed, pitch, volume, and optional auto-play. Optional barge-in uses a local Web Audio volume
threshold monitor only while speech playback is active; it is best-effort, not a trained VAD model.
Microphone capture is not sent to DreamLine by this monitor, although the selected recognition mode
still applies after speech is detected. No server voice credentials or new environment variables
are required.

“Hey DreamLine” wake-word detection, Whisper/faster-whisper, Piper/Kokoro, raw-audio upload, and
native iOS/Android speech frameworks are not implemented or device-tested. Do not treat this web app
as a background or always-listening assistant.
Location-aware chat questions request a fresh high-accuracy device fix for that message, even when
the persistent “Always share location” option is off. Asking “Where am I?” triggers an area-level
Nominatim lookup; “what places are around me?” and requests for nearby categories use the
OpenStreetMap nearby service (five requests per user per hour, within 5 km). Categories include
hospitals, pharmacies, food, groceries, fuel, healthcare, hotels, banks, ATMs, parks, transit, and
post offices. These location answers are based directly on geocoder/map results and do not call web
search or the language model to guess place names. Local weather questions use OpenWeather when
`OPENWEATHER_API_KEY` is configured (ten requests per user per hour). Map results may be
incomplete; straight-line distance is not road distance, and a place's operating status is not
verified. Place lookups do not need or consume web-search provider credentials. Location-less
requests ask for browser location sharing instead of using IP location.

When research is authorized by **Research next message** or the per-account **Auto-search when
useful** preference, the full chat message and up to two recent user messages may be sent to a
search provider. The preference is saved in browser local storage for the current account and is
off by default. Automatic mode uses deterministic freshness and explicit-search-intent rules:
current information, local discovery questions, and direct requests for online evidence trigger research; ordinary stable
questions, greetings, and writing help do not. With `"research": true`, `"researchMode"` may be
`"search"`, `"extract"`, or `"auto"` (the default); auto mode extracts a single linked page when
the message asks to read, summarize, analyze, or review it. Explicit extraction requires exactly
one HTTPS URL. `"researchProvider": "exa"` or `"researchProvider": "brave"` pins that provider and
disables automatic fallback for the request.

Automatic search rotates round-robin across configured providers; rate/quota failures are cooled
down for five minutes, authentication failures for one hour, and other transient failures for 30
seconds. If a provider fails or returns no usable sources, another configured provider may be tried.
These cooldowns are process-local and reset on restart. The app never searches in the background,
and does not send anything to a web-search provider while research is off. For current-affairs or
explicit search requests with research off, the app returns a saved in-chat explanation instead of
asking the model to guess. It also does not ask the model to answer when all providers return no
usable evidence. Source snippets are transient; extracted page content and snippets are not stored,
but generated assistant responses and their normalized source links are saved in chat history.
For local discovery questions, a fresh user-shared device location is required. The server sends
rounded coordinates to the public Nominatim service to identify an approximate area, then includes
only that area name in the query sent to the selected search provider. Without a shared location,
the app does not send a location-based query and the assistant is expected to request permission
instead of substituting IP location.
Brave results are not stored as raw
search results. Source URLs are normalized and
deduplicated; available publication dates are retained as provider-reported metadata, not
independently verified. Response source metadata includes provider and retrieval time. The model
is instructed to compare sources and disclose conflicts or stale evidence.
Brave's terms restrict retaining/redistributing results and using them to train, evaluate, or
otherwise improve AI models or services; they also require customer end-user terms and appropriate
privacy notices/consent. Review the [Brave API terms](https://api-dashboard.search.brave.com/documentation/resources/terms-of-service)
before enabling it for real users. Search queries are sent to the selected provider.
To enable alternatives, set `EXA_API_KEY` and/or `BRAVE_SEARCH_API_KEY` in the server's
environment. Provider API URLs are fixed to the official HTTPS endpoints, so no endpoint URL
variables are required. The browser automatically rotates among configured search providers;
API clients can pin one with the `researchProvider` request field.

Provider costs and access requirements vary: [Exa Lite](https://exa.ai/pricing) lists $4 per
1,000 requests and a $10 monthly Starter credit without a card; [Brave Search](https://api-dashboard.search.brave.com/documentation/pricing)
lists $5 per 1,000 requests, $5 monthly credits, and requires a card to subscribe.
[Parallel Search](https://docs.parallel.ai/getting-started/pricing) lists $1-$5 per 1,000 requests;
its API Build plan requires a card and advertises $5 monthly credits plus signup credits, while its
free Search MCP is positioned for personal use. Parallel was not added because its search overlaps
these providers and its Task API overlaps the existing Tavily Deep Research flow. Re-check provider
pricing, limits, and terms before enabling paid usage.
Tavily's current free Researcher tier offers 1,000 API
credits per month without a credit card, and basic search costs one credit. Check
the account's billing configuration and current terms at
https://www.tavily.com/pricing and search API details at
https://docs.tavily.com/documentation/api-reference/endpoint/search. For this development setup,
add your key to `.env.development.local` as `TAVILY_API_KEY=...`, then restart the server. Keep it
private; do not put it in `ai-models.free-only.json` or browser code, and do not replace existing
environment settings. Disable Pay-as-you-go if you do not want usage beyond free credits billed.
Without any configured search key, chat research remains unavailable. A research-enabled turn can
consume provider quota even if the AI response later fails, and fallback may consume more than one
provider's quota.
Deep Research is a separate, asynchronous Tavily task; use the task endpoints above rather than
the one-shot Search toggle. It is not automatically started from chat because it can consume
substantially more credits and requires task polling. Tavily currently documents dynamic Research
costs of 4-110 credits for `mini` and 15-250 credits for `pro`; the app defaults to `mini`, limits
new tasks to three per user per hour, and requires `confirmHighCost: true` before submitting `pro`.
Each task is persisted with owner-scoped access and an idempotency key.
Website extraction is a separate, explicit, single-page action; it does not crawl links or add page
content to conversation history. The Firecrawl key is server-side and optional; Jina Reader can be
used without a key, while `JINA_API_KEY` raises its rate limit. Add either key to
`.env.development.local` and restart the server. PDF URLs prefer Jina Reader; other pages prefer
Firecrawl, and Jina is used for ordinary pages when Firecrawl is unconfigured. Both adapters return
at most 24,000 characters, send no-cache/do-not-track signals, and Jina checks
robots.txt through its documented `X-Robots-Txt` header. Requests are restricted to HTTPS
public-domain URLs and limited to five pages per account per hour. Research response metadata
includes the provider and retrieval timestamp; provider-reported publication dates are explicitly
not independently verified. Search results without usable content are rejected before reaching the
AI. Jina Reader has not been live-verified from
this app; current Jina limits and terms are at [Jina Reader](https://jina.ai/reader/). Firecrawl
basic page-scrape costs and terms can change; see its [pricing](https://www.firecrawl.dev/pricing)
and [API documentation](https://docs.firecrawl.dev/api-reference/endpoint/scrape).
Project audits accept one upload up to 20 MiB, with at most 400 archive entries, 12 MiB per
expanded file, and 40 MiB expanded total. AI review skips secret-like files/content, binaries,
dependency/build/tool directories, lockfiles, unsupported file types, files above 16,000
characters, and project content above 300,000 characters or 200 source files. The audit report
lists review coverage and exclusions. Audits are limited to five per account per hour. Suggested
fixes are applied only when the exact source snippet matches uniquely; changes the app cannot
apply safely are reported without being written.

## Tests

```bash
npm test          # unit tests (no database needed)
npm run check     # syntax-check every source and test file
```

Database-backed integration tests (auth, AI usage, and conversations) run against MongoDB when you
provide a **disposable** database whose name contains `test` (the `users` collection is wiped):

```bash
# macOS / Linux / Git Bash
MONGODB_TEST_URI=mongodb://127.0.0.1:27017/universal_ai_test npm test
# Windows PowerShell
$env:MONGODB_TEST_URI="mongodb://127.0.0.1:27017/universal_ai_test"; npm test
```

Without `MONGODB_TEST_URI` those tests are reported as skipped, not passed.

## AI providers

Add the keys you have to `.env` (see `.env.example`); providers without credentials stay disabled.
Nothing is ever sent to a provider until you call it, and keys never leave the backend.

The bundled `AI_MODELS_CONFIG_PATH=./ai-models.free-only.json` policy allows Groq models,
OpenRouter/UnoRouter model IDs ending in `:free`, and Gemini/Cloudflare models verified by the
providers' official pricing catalogs. `FREE_ONLY_MODE=true` is the default and centralizes
eligibility enforcement before every request. Provider adapters own their eligibility rules and
the central router delegates to them through one contract. The catalog is cached and refreshed
periodically; failed refreshes retain the last verified cache, while a provider with no verified cache fails
closed. Free tiers have changing availability and rate limits, so this setup cannot promise
uninterrupted service; automatic fallback moves to another eligible model/provider when a request
fails.

```bash
node scripts/ai-smoke.mjs                          # list each provider's models (one cheap call each)
node scripts/ai-smoke.mjs --run --model groq:<model-id>             # subject to Groq free-tier limits
node scripts/ai-smoke.mjs --run --model openrouter:<model-id:free>  # model ID must end in :free
node scripts/ai-smoke.mjs --run --model unorouter:<model-id:free>   # model ID must end in :free
```

At start-up the server asks each configured provider which models it offers (in the background;
it never delays or fails start-up). Model names are never hard-coded: they come from discovery,
optionally refined by a models file (`AI_MODELS_CONFIG_PATH`, see `AI_PROVIDERS.md`).
With the included allowlist, the smoke script refuses generation against non-allowlisted models,
non-free OpenRouter/UnoRouter IDs, and Gemini/Cloudflare IDs that the official pricing catalogs
have not verified.

## Running behind a proxy / load balancer

Set `TRUST_PROXY` to the number of proxies in front of the app (for example `1`). Left at `0`,
every client behind the proxy shares one rate-limit bucket. Do not set it when the app is
directly exposed, because clients could then spoof their IP address.

## Security notes

- Never commit `.env`. Use HTTPS in production. Keep provider keys server-side.
- Access tokens last 15 minutes. Disabled accounts are rejected immediately, and roles are
  read from the database, not from the token.
- Refresh-token rotation, logout/revocation, email verification and password recovery are
  not implemented yet.
- This is not a production security sign-off. See Known limitations in the status document.
