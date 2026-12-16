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
- layered rate limiting (MongoDB-shared in production; per-IP+email login, per-IP login ceiling, sign-up)
- user registration and login, bcrypt password hashing, password changes with session revocation,
  and password-confirmed account deletion with associated account-data cleanup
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
- **My Life Guide**: chat naturally in the dedicated My Life tab and personal statements are
  automatically saved as private, owner-scoped journal memories, including identity and confirmed
  social profiles, health and hygiene details, daily activities, places visited, purchases,
  experiences, values, preferences, goals, dreams, and plans. Each entry records when it was written;
  explicit dates and relative dates such as today, yesterday, tomorrow, and next week are indexed.
  Questions about weekdays, today, yesterday, tomorrow, this/last/next week, this/last month, or a
  stated date retrieve up to 100 matching entries from that period. Social-profile notes are the
  user's own claims, not OAuth connections or external verification. Regular conversations are not
  automatically scanned or saved. Review, edit, and delete memories from the My Life memories page.
  Life Guide replies use relevant saved context to tailor practical guidance. Memories are only
  retrieved inside the dedicated My Life conversation, never regular-chat prompts. Apparent
  credentials and payment details are not saved.
  Stated spending, income, bills, and purchases can be kept as ledger notes; totals use only clearly
  stated amounts in the same currency, and summaries disclose when a period exceeds the context
  limit. The browser's IANA time zone resolves relative date requests; logged timestamps remain UTC
  in storage.
  Relevant memories are sent to the configured AI provider to answer, and the provider's
  data-handling terms still apply. Memories are not used by DreamLine to fine-tune models. Health
  entries are self-reported, not verified diagnoses; future predictions are uncertain scenarios,
  not facts, and the assistant should support the user's agency rather than claim human or
  religious authority.
- **Web research**: use **Research next message** for one-time consent, or enable the per-account
  **Auto-search when useful** preference. Automatic mode searches for current facts—including
  requests for businesses, facilities, employers, or job openings in a named area—or explicit
  requests for online evidence, but skips greetings and ordinary stable/general questions. It
  queries every configured Tavily and Exa provider plus keyless DuckDuckGo in parallel so results
  can be compared; failed providers are reported as partial coverage. A provider can be pinned with
  `researchProvider`, in which case only that provider is queried. The preference is stored in this browser
  for the signed-in account and is off by default. Requests to summarize/read one explicitly linked
  HTTPS page prefer Firecrawl and fall back to Jina Reader; PDFs prefer Jina.
  API clients can set `researchMode` to `search` or `extract`, and may pin a provider with
  `researchProvider` for search mode. Up to ten deduplicated HTTPS sources and available publication dates
  are passed to the configured AI provider. For chat research, the top pages from up to three distinct
  domains are read through the bounded, public-URL-validated page reader; other sources retain their
  search snippets. Failed page reads are disclosed, and unread pages are not presented as full-page evidence.
  Sources without usable snippets are rejected before AI generation. Up to ten validated HTTPS
  source links, with provider and retrieval-time metadata, are saved separately with each researched
  assistant message and displayed in a collapsible source list; they are not appended to the answer
  text. Provider publication dates are reported as unverified metadata. Detected
  current-affairs or explicit online-search requests receive a clear in-chat notice when research is
  off; they are not sent to the AI to guess. A search with no usable evidence also cannot reach the
  AI model. Chat research is limited to 20 research-enabled requests per account per hour; one
  request can call every configured provider. The
  keyless DuckDuckGo provider is available without a search API key. Auto-search on ordinary
  messages does not consume this quota. API providers are included only when their server-side keys
  are set. Search queries and up to two recent user messages are sent to each configured provider;
  enabling research can therefore share context with multiple providers and consume credits or incur
  charges according to their account terms.
  When web research is explicitly requested for a nearby-place question, map-provider results remain
  the only distance-verified listings; live web mentions appear separately with distance and current
  availability marked unverified.
- **On-demand website extraction**: signed-in users can request one public HTTPS page as bounded
  Markdown through Firecrawl or Jina Reader. Provider errors fail over to another configured
  extractor. Extracted content is untrusted and is not automatically sent to the chat model.
- **Live place and address research**: the Research page and authenticated
  `POST /api/v1/research/places` query all configured web-search providers in parallel for a named
  place, business, landmark, or address. Search snippets are returned by default; API clients may set
  `readPages: true` to read up to three result pages with the preferred configured website extractor.
  Nearby **Find places** searches use snippets only to reduce latency and provider usage. Each search
  also runs this live search using a named area (never raw device coordinates) to surface newer web
  mentions alongside the separate
  map-provider results. Map listings require a fresh fix within ±100 m; a fix up to ±5 km can still
  run area-only web research, clearly marked as imprecise and without mapped distances. Web findings
  show their source/date and whether a page was read; they are not distance-verified map listings,
  exact addresses, or confirmed opening hours. Place research is limited to 10 searches per account
  per hour and may consume search or extraction provider quotas or credits; page extraction is opt-in
  and may incur additional usage.
- **Deep Research**: authenticated tasks use Tavily Deep Research when configured and augment its
  input with bounded live snippets from every configured web-search provider. If Tavily Deep
  Research is unavailable or cannot start, the task returns a clearly labeled report of live search
  snippets instead, when usable sources are available; it does not present that fallback as a
  synthesized deep report. Provider failures are retained and shown. Task reports are persisted;
  raw search snippets are not separately persisted as source fields.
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
- `POST /api/v1/auth/password` - change password (`currentPassword`, `newPassword`); invalidates existing access tokens
- `DELETE /api/v1/auth/account` - permanently delete the account and its stored account data (requires `{ "password": "..." }`)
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
- `GET /api/v1/life/memories?limit=50&before=<memory-id>` - list your private My Life memories
- `POST /api/v1/life/memories` - save a user-approved memory
- `PATCH /api/v1/life/memories/:memoryId` - edit a saved memory
- `DELETE /api/v1/life/memories/:memoryId` - permanently delete a saved memory
- `GET /api/v1/ai/providers` - authenticated provider/model readiness diagnostics, including
  capability and free-policy eligibility; never returns API keys or provider endpoints
- `GET /api/v1/research/status` - check which search providers are configured
- `POST /api/v1/research/extract` - extract one page (`{ "url": "https://..." }`); authenticated
  and limited to five pages per account per hour; uses Jina Reader without an API key
- `POST /api/v1/location/reverse-geocode` - return an approximate area by default; clients may set
  `"precise": true` after separate user consent to send unrounded coordinates for the best
  provider-supplied address; tries LocationIQ, Geoapify, TomTom, then the rate-limited public
  OpenStreetMap fallback when needed and returns one selected result.
- `POST /api/v1/location/forecast` - return a bounded local forecast using Open-Meteo by default,
  OpenWeather only when `OPENWEATHER_ENABLED=true` and its key is configured; Open-Meteo is the
  fallback
- `POST /api/v1/location/weather` - fetch current weather for coordinates explicitly shared by
  the signed-in user; Open-Meteo is the free default, with OpenWeather opt-in via
  `OPENWEATHER_ENABLED=true` and its key, and Open-Meteo used as fallback
- `POST /api/v1/location/nearby` - perform a fresh live search of supported nearby categories using an explicitly shared
  device fix, accuracy, and timestamp; requires a fix no older than two minutes and no worse than
  ±100 m; tries configured Geoapify, explicitly entitled LocationIQ, TomTom, then optional Google
  Places. Every configured provider is queried for each request, subject to quota and failure
  cooldowns. Results are not cached; the legacy `remember` input is ignored. Every provider is
  constrained to the radius selected by the user; use a wider radius to search farther. Provider
  data may be incomplete or outdated.
- `DELETE /api/v1/location/nearby-context` - legacy compatibility endpoint; nearby results are not cached
- `GET /api/v1/location/nearby-provider` - report the first configured nearby provider; never
  returns API key material
- `GET /api/v1/location/providers` - report selected and fallback weather/nearby providers;
  never returns API key material
- `POST /api/v1/research/places` - search configured live web providers for a named place or address;
  optionally set `{ "readPages": true }` to extract up to three result pages
- `POST /api/v1/research/tasks` - start authenticated Deep Research or a clearly labeled live-search
  report (requires a unique `Idempotency-Key`; defaults to `mini`; `pro` additionally requires
  `confirmHighCost: true`)
- `GET /api/v1/research/tasks?limit=20&before=<task-id>` - list your recent task summaries
- `GET /api/v1/research/tasks/:taskId` - retrieve task status or its completed report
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
Set `"research": true` on a conversation message or stream request to request DuckDuckGo search or
single-page extraction for that message; omit it or set it to `false` for ordinary chat. API
clients may select the registered `"duckduckgo"` provider. The web UI provides this as a
one-message toggle.
Conversation generation may include a one-time `locationContext` with numeric `latitude`,
`longitude`, device-reported `accuracy`, and an ISO `timestamp`. The server rejects stale readings
and does not store the location context itself. A “where am I?” chat request uses reverse geocoding,
returns the mapped result and device coordinates rounded to five decimal places, and saves that
answer in conversation history. The reply includes the device-reported accuracy and a map link;
reported accuracy is not a guarantee of the true position. Street lookup is attempted only when the
shared fix reports accuracy within ±500 m; otherwise the result is area-level. This lookup is
deterministic and does not go through web search or the AI model. For other local web research, the
user must share a fresh location and enable research; DreamLine reverse-geocodes before searching
and uses the resulting place label as context. Device coordinates are not sent to the web-search provider. The backend never reads device sensors
or satellite signals. Location acquisition happens in the frontend: browsers use the Geolocation API,
and the Capacitor app uses the platform location plugin after OS permission. Android's plugin
includes Google Play Services location support; the operating system may combine satellite/GNSS,
Wi-Fi, cellular, and other permitted signals. DreamLine does not directly control satellites, scan
Wi-Fi access points, or expose router/device identifiers. Reported accuracy varies and does not
guarantee a precise street address. The optional Google Maps directions link sends
selected-place coordinates to Google only if clicked. Nearby searches send shared device coordinates
to configured, eligible nearby providers. Google Places receives coordinates for a focused search
within the closest kilometre only when explicitly enabled and may incur charges. TomTom is not
queried for searches up to 1 km; for wider searches, its results are only included beyond 1 km.
Open **Map** from the app navigation, or use **Open map**/**Find me on map** in the Nearby page.
The map opens only when requested and draws the current device fix and OS-reported accuracy circle.
It is a view, not the location service: tracking can continue with the map closed. It uses Esri
imagery or OpenStreetMap streets and sends tile requests for the viewed area. Non-Google nearby
results can be shown as map pins; Google Places results remain linked to Google Maps.
A separate, off-by-default automatic-surroundings setting sends a fresh fix to the configured nearby
provider while tracking is active; a recent snapshot is held in the app only and is never reused to
answer a chat question. Browser location tracking pauses when the tab is hidden and cannot provide
reliable closed-app background location. Native apps use the background-location plugin with a
visible Android notification where permitted; OS battery policy or force-stop can still stop it.
Movement sensors run only while tracking is active and supported; background movement may be
estimated from location updates when the OS delivers them, while hardware-sensor delivery is
OS-dependent. The recent history is bounded, held in tab memory only, and can be deleted. No raw Wi-Fi
scan, BLE discovery, or network traffic access is implemented.
An optional **Weather now** action makes a separate request only after the user clicks it.
The server uses Open-Meteo by default, even if an OpenWeather key is present. OpenWeather is used
only when both `OPENWEATHER_ENABLED=true` and `OPENWEATHER_API_KEY` are configured; it falls back
to Open-Meteo if that request fails. OpenWeather may have usage charges, so check your account's
terms before enabling it. Coordinates sent to OpenWeather are rounded to two decimal places.
Weather data is not saved. Keep provider keys server-side and check
[OpenWeather API documentation](https://openweathermap.org/api/current) and
[pricing](https://openweathermap.org/price) for current limits, terms, and possible charges.
Reverse geocoding is a separate, authenticated endpoint. Its default area lookup rounds coordinates
to three decimals (about a 100 m grid); precise lookup sends unrounded coordinates to the configured
LocationIQ, Geoapify, then TomTom providers. If none returns a street result, the optional
OpenStreetMap Nominatim fallback is tried. Nominatim is a public community service, not a guaranteed
production SLA; calls are globally paced to at most one per second using the shared MongoDB quota
store and capped at 500 per day by default. Disable it with `NOMINATIM_FALLBACK_ENABLED=false` if
you use only dedicated providers. The app returns one selected result instead of listing conflicting
provider guesses; map data cannot guarantee an exact address. Provider failures trigger a temporary
cooldown. Each HTTP attempt is limited to five seconds, with a twelve-second overall lookup budget.
Results are cached in bounded process memory for the configured TTL.
Nearby search is another separate action: select pharmacies, food, groceries, fuel, healthcare,
hotels and lodging, banks, ATMs, shopping centres, parks, public transport, or post offices, choose
a radius (500 m to 5 km), then click **Find places**. Searches require an actual browser/device fix
no older than two minutes and with reported uncertainty of ±100 m or better. The server enforces
the same checks for both chat and the Nearby page; it will not substitute IP location. This is a
practical quality threshold, not a guarantee of exact GPS coordinates. The browser may combine GPS,
Wi-Fi, or cellular signals, and the app cannot force a more accurate fix.

Nearby search merges results from configured providers: Geoapify, LocationIQ only when
`LOCATIONIQ_NEARBY_ENABLED=true`, and TomTom. It skips unconfigured providers, validates and
normalizes result coordinates, deduplicates cross-provider matches, and sorts by Haversine distance,
returning at most twenty results within the selected radius. Every nearby lookup makes fresh requests
to configured providers; normalized nearby results are not cached. Wide-radius searches prioritize up to
fourteen results within 1 km and reserve at most six for farther distances; unused farther slots
are filled with additional close results. It searches Google Places (New) only
within the closest kilometre when it is explicitly enabled. Geoapify and explicitly entitled
LocationIQ can provide results across the selected radius. TomTom is called only for radii greater
than 1 km, and its listings within the closest kilometre are discarded so it cannot determine the
closest places. Missing provider responses are identified. Google Places may incur charges and is
governed by its monthly request cap.
Each listing includes its actual provider and attribution; empty results mean “no mapped listings
returned,” not proof that no place exists. Requests are bounded by five-second per-provider timeouts
and a twelve-second total budget. Reverse-geocoding results retain their separate short-lived cache.
Per-account hourly limits and provider-wide daily/monthly caps are shared atomically across routes
and replicas using the configured MongoDB quota store. A shared per-provider pace limits outbound
attempts to at most one per second. These limits cover this app only; provider dashboards remain
authoritative for quota and billing.

OpenStreetMap Nominatim is used only as a last-resort reverse-geocoding provider, capped at 500
requests per day by default and limited to one request per second across replicas. No public
Overpass or Photon nearby-place integration is enabled. Geoapify and LocationIQ may themselves use
OpenStreetMap-derived data. Nearby searches still require a genuine device fix (fresh within two
minutes and accuracy within ±100 m); selecting another map-data provider does not improve the GPS
measurement itself.

### Configure location provider keys

The empty variables and correct API hosts are in `.env.example`. Copy only the needed values into
your private local development environment and Railway Variables; never paste keys into chat or
commit them.

- **Geoapify (recommended first provider):** create a project at
  [Geoapify MyProjects](https://myprojects.geoapify.com/), then copy the generated API key. Its
  official page currently lists up to 3,000 free credits/day with no credit card. Add it as
  `GEOAPIFY_API_KEY`; keep `GEOAPIFY_BASE_URL=https://api.geoapify.com`.
  [Places API docs](https://apidocs.geoapify.com/docs/places/) ·
  [Reverse Geocoding docs](https://apidocs.geoapify.com/docs/geocoding/reverse-geocoding/) ·
  [Pricing](https://www.geoapify.com/pricing/)
- **LocationIQ (reverse-geocoding fallback):** register at
  [LocationIQ](https://my.locationiq.com/), then copy an Access Token from its dashboard. Set
  `LOCATIONIQ_API_KEY`; the default US host is `https://us1.locationiq.com` (EU users may use
  `https://eu1.locationiq.com`). Its published Free plan lists Geocoding APIs and 5,000 daily
  requests, but does not list Nearby/POI access. Accordingly Nearby is **off by default** and the
  key is used for reverse geocoding only. Do not set `LOCATIONIQ_NEARBY_ENABLED=true` unless your
  account dashboard confirms the endpoint is included in your plan. The local development setting
  is explicitly enabled on user request because their account reports Nearby Places access; this
  does not verify its quota or billing terms. Configure the same flag in Railway to enable it there.
  Add the required LocationIQ attribution link when showing its results.
  [Reverse API docs](https://docs.locationiq.com/docs/reverse-geocoding) ·
  [Pricing](https://locationiq.com/pricing)
- **TomTom (third provider):** register at [MyTomTom](https://my.tomtom.com/) and copy the key from
  [API & SDK Keys](https://my.tomtom.com/keys). Set `TOMTOM_API_KEY`; keep
  `TOMTOM_BASE_URL=https://api.tomtom.com`. Current pricing lists 2,500 monthly Search API requests
  and 20,000 monthly reverse-geocoding requests for free; these are separate API quotas and may
  change. It is the last configured paid reverse-geocoder fallback.
  [Nearby Search docs](https://docs.tomtom.com/search-api/documentation/search-service/nearby-search) ·
  [Pricing](https://developer.tomtom.com/pricing) ·
  [API key steps](https://docs.tomtom.com/platform/documentation/my-tomtom/how-to-get-a-tomtom-api-key)

**Free tiers are quota-limited, not guaranteed unlimited or permanently free.** The app also uses
MongoDB-backed shared request ceilings (default 1,000 Geoapify/day, 2,000 LocationIQ/day,
1,000 TomTom nearby/month, and 500 OpenStreetMap Nominatim fallback requests/day). The counter is atomic and
shared by all Railway replicas using the same MongoDB database; when the database cannot enforce a
quota, provider requests fail closed. Per-account provider-aware hourly limits are also atomic and
shared across replicas and location routes (fixed UTC hour windows). A shared atomic pace limits each
provider to at most one outbound attempt per second across replicas. These ceilings cover this app
only, not usage of the same key elsewhere, and are request attempts rather than provider credits.
Geoapify and LocationIQ daily caps combine nearby and reverse-geocoding attempts. TomTom has separate
monthly nearby and reverse-geocoding caps. Set dashboard hard limits too,
especially for credits/billing; confirm actual plan entitlements before enabling any provider.
Per-account hourly throttles are also shared across location and chat routes in each server process.
Keep keys on the server. Geoapify and LocationIQ keys are sent to their services in HTTPS query
parameters; app logs do not include provider query strings. TomTom nearby quota is monthly; the shared cap is deliberately below the published free quota but should still be matched to the account's
dashboard and any other use of that key.

On the Nearby page, **Automatically research surroundings** is off by default and requires
**Keep location tracking active** to be enabled first. While location tracking is active, it requests
a generic mapped-place search within 5 km no more than once every 15 minutes, and only for a fresh
device fix accurate to ±100 m or better. Results are shown in the app for up to 10 minutes, but are
never reused to answer a chat question; every new nearby chat query makes a fresh provider request.
This is a bounded map lookup, not exhaustive environmental surveillance; Wi-Fi and Bluetooth scans
remain unavailable.

Google Places (New) is an optional close-range source only when both `GOOGLE_PLACES_ENABLED=true`
and `GOOGLE_PLACES_API_KEY` are configured. In the backend environment (local
`.env.development.local`/`.env.local` or your production host's environment settings), set:

```env
GOOGLE_PLACES_ENABLED=true
GOOGLE_PLACES_API_KEY=your_server_side_key
GOOGLE_PLACES_MONTHLY_REQUEST_LIMIT=100
```

Replace `100` with the maximum number of requests you want this app to attempt in a month. Create a
Google Cloud project, enable Places API (New), configure billing and a project quota, and restrict
the key to Places API. Keep it on the backend, never in `VITE_*` or frontend files. Restart/redeploy
the backend and check authenticated `GET /api/v1/location/providers` for `google_places` configured.
A positive app cap is mandatory. The cap applies only to this app's requests, not other uses of the
key.

Google is not part of the free-only source set and may incur charges. It receives the user's device
coordinates for each nearby search while enabled; its search radius is capped at 1 km, and the shared
monthly app quota is checked before each request. Check
`GET /api/v1/location/providers` to see configured providers and their order; the response never
includes credentials.
The API requires a Google Cloud project, Places API (New), billing, and may incur charges. Restrict
the key to Places API and your server, and set project quotas/budget alerts before enabling it.
Check Google's [current pricing](https://mapsplatform.google.com/pricing/) and
[Nearby Search documentation](https://developers.google.com/maps/documentation/places/web-service/nearby-search)
first. Do not put this key in the frontend. Google listings are displayed live but are not stored in
conversation history; after reload, the history shows a notice to run the lookup again. Each result
keeps its provider attribution; Google listings link to Google Maps and are not drawn over the
non-Google basemap.

Nearby listings are ordered by approximate straight-line distance, not road or walking distance.
Directions open Google Maps; tapping a link sends the selected place coordinates to Google.
Attribution is shown for the provider that returned the results. Geoapify and LocationIQ listings
may include OpenStreetMap-derived data, available under the
[Open Database License](https://www.openstreetmap.org/copyright). Results can be incomplete or
outdated and do not prove a business is operating or open. Area lookup requires accuracy within
5 km, precise address lookup is attempted only within accuracy of 500 m, and nearby search still
requires accuracy within 100 m. Weather coordinates are rounded to two decimals (about 1 km);
approximate reverse-geocoding coordinates are rounded to three decimals.

Chat requests for a specific nearby place use mapped results directly rather than asking a language
model to invent or rank place names from general web snippets. If web research is explicitly enabled
for that message, Tavily, Exa, or another configured search provider can add a separate list of web
mentions; those mentions are not map-verified and have no verified distance or current availability,
so they are never added as map pins. If the device fix is stale or its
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

Real-time voice chat is a separate, explicitly started full-duplex WebSocket session. Configure
`OPENAI_LIVE_API_KEY` on the backend; without it the chat button stays unavailable, while regular
speech dictation continues to work. The browser captures mono PCM16 audio at 24 kHz with an
AudioWorklet, and the backend relays it to OpenAI without exposing the provider key or the user's
long-lived access token to the WebSocket. A short-lived, single-use ticket authenticates the
connection. Only one live voice session per account is allowed, and sessions end after 30 minutes.

GPT-Live handles live audio and transcripts; each substantive user turn is delegated into the
existing authenticated DreamLine chat stream. This preserves the active conversation's memory,
research, location, and life-mode behavior, and saves the recognized user message and assistant
reply in that conversation. Spoken replies are streamed back as audio; they do not depend on browser
speech synthesis or the dictation preferences. Microphone audio and transcripts are sent to OpenAI
for this feature, and OpenAI Live/model usage may be billed separately. Users must start and end the
session explicitly. Browser `SpeechSynthesis` remains available for optional playback of ordinary
text-chat replies. Optional barge-in for ordinary synthesized replies uses a local Web Audio volume
threshold monitor; it is best-effort, not a trained VAD model.

“Hey DreamLine” wake-word detection, Whisper/faster-whisper, Piper/Kokoro, and native iOS/Android
speech frameworks are not implemented or device-tested. Do not treat this web app as a background
or always-listening assistant. Live audio has not been verified against a configured OpenAI Live
account or on a physical mobile device.
Location-aware chat questions request a fresh high-accuracy device fix for that message, even when
the persistent “Always share location” option is off. Asking “Where am I?” triggers a reverse-
geocoder lookup; “what places are around me?” and requests for nearby categories use the configured
provider waterfall (within 5 km). Per-account limits use the strictest hourly cap among the
configured providers and do not replace provider-side quota controls. Categories include
hospitals, pharmacies, food, groceries, fuel, healthcare, hotels, banks, ATMs, parks, transit, and
post offices. These location answers are based directly on geocoder/map results and do not call web
search or the language model to guess place names. Local weather questions use Open-Meteo by
default; OpenWeather is used only when `OPENWEATHER_ENABLED=true` and its key is configured (ten
requests per user per hour, with Open-Meteo fallback). Map results may be
incomplete; straight-line distance is not road distance, and a place's operating status is not
verified. Place lookups do not need or consume web-search provider credentials. Location-less
requests ask for browser location sharing instead of using IP location.

When research is authorized by **Research next message** or the per-account **Auto-search when
useful** preference, the full chat message and up to two recent user messages may be sent to every
configured search provider. The preference is saved in browser local storage for the current
account and is off by default. Automatic mode uses deterministic freshness and explicit-search-intent rules:
current information, local discovery questions, and direct requests for online evidence trigger research; ordinary stable
questions, greetings, and writing help do not. With `"research": true`, `"researchMode"` may be
`"search"`, `"extract"`, or `"auto"` (the default); auto mode extracts a single linked page when
the message asks to read, summarize, analyze, or review it. Explicit extraction requires exactly
one HTTPS URL. `"researchProvider"` may pin `"tavily"`, `"exa"`, or `"duckduckgo"`; a
pinned provider does not fail over.

Automatic search runs configured providers in parallel and combines/deduplicates their results.
Provider quota/auth/transient errors receive cooldowns before retry; successful providers still
contribute evidence when another provider fails, and the answer is told when coverage is partial.
DuckDuckGo also has an HTML fallback. The app never searches in the background and does not send
anything to a web-search provider while research is off. For current-affairs or
explicit search requests with research off, the app returns a saved in-chat explanation instead of
asking the model to guess. It also does not ask the model to answer when all providers return no
usable evidence. Source snippets are transient; extracted page content and snippets are not stored,
but generated assistant responses and their normalized source links are saved in chat history.
For local discovery questions, a fresh user-shared device location is required. The server sends
rounded coordinates to the configured reverse-geocoding provider to identify an approximate area, then includes
only that area name in the query sent to the selected search provider. Without a shared location,
the app does not send a location-based query and the assistant is expected to request permission
instead of substituting IP location.
Source URLs are normalized and deduplicated; available publication dates are retained as
provider-reported metadata, not independently verified. Search results and extracted content are
transient. Tavily, Exa, and Firecrawl are used when their server-side keys are configured;
Jina Reader works without a key and can use `JINA_API_KEY` when supplied. The separate asynchronous
Tavily Deep Research endpoint also requires `TAVILY_API_KEY`. These APIs can consume free-tier
quotas or be billed depending on provider-account settings. Research/extraction are opt-in, and
Deep Research requires an explicit task request; check each provider's quota and billing controls.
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

Set `TRUST_PROXY` to the number of proxies in front of the app (for example `1`) so IP-based
limits use the client address. Do not set it when the app is directly exposed, because clients
could then spoof their IP address. Production HTTP rate-limit counters are shared through MongoDB;
development and tests use the in-memory store.

## Security notes

- Never commit `.env`. Use HTTPS in production. Keep provider keys server-side.
- Access tokens last 15 minutes. Disabled accounts are rejected immediately, roles are read from
  the database, and password changes revoke existing tokens. Browser sign-out clears the local
  token but does not individually revoke it server-side; it expires within 15 minutes.
- Password recovery and email verification are not implemented. Authenticator-based MFA is not
  required; the sign-in flow remains email and password.
- This is not a production security sign-off. See Known limitations in the status document.
