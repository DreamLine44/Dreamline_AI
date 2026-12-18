# DreamLine self-hosted live voice

DreamLine runs speech inference in a separate Hugging Face Speech-to-Speech
process. The Node backend authenticates the user, issues a short-lived,
single-use browser ticket, and relays audio and Realtime events. The speech
service calls no paid speech API. DreamLine still obtains the assistant answer
through its existing authenticated conversation flow, preserving conversation
history, memory, and enabled tools.

The browser-to-Node transport is WebSocket over HTTPS (`wss://`). The current
DreamLine browser client does not use WebRTC, although the upstream service
supports it. Keep the unauthenticated Python listener on loopback; the included
Caddy reverse proxy supplies TLS and a bearer-token boundary for a remote host.

## Selected configurations and hardware

| Config | VAD | STT | Local voice orchestrator | TTS | Hardware |
|---|---|---|---|---|---|
| `config.yaml` | Silero | Parakeet TDT 0.6B | Qwen3.5-4B | Qwen3-TTS 1.7B | Upstream lists 24 GB GPU VRAM for the default Windows/Linux LLM path. CPU fallback exists but is too slow for natural turn-taking. |
| `config-small.yaml` | Silero | Faster-Whisper `tiny`, CPU `int8` | Qwen3.5-0.8B, CPU | Kokoro-82M, CPU | No GPU required. Upstream does not publish a minimum or a real-time benchmark for this exact combination. Plan for **at least 8 GB RAM, 4 CPU cores, and 10 GB free model/cache disk**; **16 GB RAM and 4+ modern cores** is the practical deployment target. These are deployment estimates, not vendor guarantees. |

The small configuration is the selected low-resource path for initial browser
testing. It is not expected to perform well on the development laptop: it has a
four-core 1.1 GHz Pentium N4200 and 7.8 GiB usable RAM, and Windows is not in the
upstream project's current CI compatibility matrix. The laptop can be used to
check installation or a short smoke test, but the recommended setup is to run
inference on a separate Linux host. The remote host needs persistent storage for
the downloaded weights.

`tiny` is multilingual; the orchestrator and TTS weights are downloaded on
first start. All selected weights remain local to the Python service. Reducing
the model sizes trades response quality and latency; it does not change the
DreamLine conversation model or provider settings.

## Run locally on Windows (smoke test)

### Lightweight integration mock

For frontend/backend integration work without installing speech models, run:

```powershell
npm run voice:mock
```

The mock listens on `ws://127.0.0.1:8765/v1/realtime` and exposes
`http://127.0.0.1:8765/v1/realtime/capabilities`. Configure
`LIVE_VOICE_SERVICE_URL=ws://127.0.0.1:8765/v1/realtime` in the Node
environment and restart Node. The adapter sends deterministic mock transcript,
tool-call, and response events; it does not perform microphone transcription,
speech synthesis, or model inference. It is suitable only for integration and
UI development and must not be deployed as a production voice service.

Use Python 3.11. From the backend project root in PowerShell:

```powershell
py -3.11 -m venv .voice-venv
.\.voice-venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install "speech-to-speech[faster-whisper,kokoro]==1.1.0"
speech-to-speech serve -f .\voice-service\config-small.yaml --name dreamline
```

The server listens on `ws://127.0.0.1:8765/v1/realtime`. The first run downloads
the models. In the Node backend environment, set:

```dotenv
LIVE_VOICE_SERVICE_URL=ws://127.0.0.1:8765/v1/realtime
LIVE_VOICE_SERVICE_TOKEN=
```

Restart Node after changing its environment. Do not expose port 8765 publicly.
If Windows package installation fails, use the Linux deployment below; upstream
does not test the package on Windows.

## Remote Linux deployment

Run the Python process independently on an Ubuntu 22.04/24.04 x86-64 host. Use
`config-small.yaml` on a CPU-only host. For the primary `config.yaml`, use a
Linux/NVIDIA host with at least the upstream-listed 24 GB VRAM. A persistent
model cache of 10 GB or more is recommended.

### 1. Install the service

Copy or clone the backend repository to `/opt/dreamline-ai`, then run:

```bash
sudo apt update
sudo apt install -y python3.11 python3.11-venv
sudo useradd --system --home /var/lib/dreamline-voice --create-home --shell /usr/sbin/nologin dreamline-voice
sudo install -d -o dreamline-voice -g dreamline-voice /opt/dreamline-ai /var/lib/dreamline-voice/huggingface
sudo chown -R dreamline-voice:dreamline-voice /opt/dreamline-ai
sudo -u dreamline-voice python3.11 -m venv /opt/dreamline-ai/.voice-venv
sudo -u dreamline-voice /opt/dreamline-ai/.voice-venv/bin/python -m pip install --upgrade pip
sudo -u dreamline-voice /opt/dreamline-ai/.voice-venv/bin/python -m pip install \
  --index-url https://download.pytorch.org/whl/cpu torch torchaudio
sudo -u dreamline-voice /opt/dreamline-ai/.voice-venv/bin/python -m pip install \
  "qwentts-cpp-python==0.3.1+cpu" \
  --find-links https://huggingface.co/datasets/andito/qwentts-cpp-python-wheels/tree/main/whl/cpu
sudo -u dreamline-voice /opt/dreamline-ai/.voice-venv/bin/python -m pip install \
  -r /opt/dreamline-ai/voice-service/requirements.txt
```

The CPU PyTorch command is intentionally separate because it must come from
the CPU wheel index. `requirements.txt` contains the Speech-to-Speech
package and the Faster-Whisper/Kokoro extras used by `config-small.yaml`.
The upstream package is run by its `speech-to-speech` CLI in the included
systemd unit. Uvicorn is not added as an assumed process manager because this
repository does not have evidence that the package exposes an ASGI/ASGI
application entry point; systemd (or another supervisor) is the supported
direct-process boundary here.

The CPU PyTorch and Qwen TTS CPU wheels avoid pulling a CUDA runtime onto a
CPU-only host. The selected small config uses Kokoro rather than Qwen3-TTS, but
the upstream package declares its default Qwen3-TTS backend as a dependency.

Install the provided systemd unit and start the independent service:

```bash
sudo cp /opt/dreamline-ai/voice-service/deploy/dreamline-voice.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dreamline-voice
sudo journalctl -u dreamline-voice -f
```

The Python listener binds to `127.0.0.1:8765`; do not open this port in the
firewall. Wait for model loading to complete before checking service health.

### 2. Add TLS and remote-service authentication

Point a DNS name such as `voice.example.com` at this host. Allow inbound ports
80 and 443. Install Caddy from its official package repository, then install
the included Caddyfile:

```bash
sudo cp /opt/dreamline-ai/voice-service/deploy/Caddyfile /etc/caddy/Caddyfile
```

Generate one shared token and save it in `/etc/dreamline-voice.env`:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
sudoedit /etc/dreamline-voice.env
sudo chmod 600 /etc/dreamline-voice.env
```

The file must contain these two lines, with the same newly generated token on
the proxy and Node backend:

```dotenv
VOICE_DOMAIN=voice.example.com
LIVE_VOICE_SERVICE_TOKEN=replace-with-the-generated-token
```

Install Caddy using its official Ubuntu/Debian package repository:

```bash
sudo apt install --yes debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo chmod o+r /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy
```

Copy the included proxy configuration and unit. Stop the package's default
Caddy service so the authenticated unit is the only process binding ports 80/443:

```bash
sudo cp /opt/dreamline-ai/voice-service/deploy/dreamline-voice-proxy.service /etc/systemd/system/
sudo systemctl disable --now caddy
sudo systemctl daemon-reload
sudo systemctl enable --now dreamline-voice-proxy
sudo systemctl status dreamline-voice-proxy
```

Caddy provisions TLS automatically. Its reverse proxy keeps the WebSocket
upgrade and forwards the `Authorization: Bearer ...` header to the Python
service. Do not publish the token in frontend configuration or a browser URL.

### 3. Connect the Node backend

Set these values in the Node backend's server-side environment and restart it:

```dotenv
LIVE_VOICE_SERVICE_URL=wss://voice.example.com/v1/realtime
LIVE_VOICE_SERVICE_TOKEN=<the-same-generated-token>
```

Remote service URLs must use `wss://`, and remote URLs require a token of at
least 32 characters. The backend sends the token only to the Python service for
capability checks and the upstream WebSocket. The browser continues to use the
authenticated DreamLine endpoint and never receives this token.

Check `GET /api/v1/voice/status` while signed in. It should report
`configured: true` and `available: true`; otherwise inspect
`journalctl -u dreamline-voice` and `journalctl -u dreamline-voice-proxy`.

## Free hosting findings

The $0 architecture should treat the browser-native voice path as the primary
candidate until a genuinely free, always-on voice host is proven:

- Vercel Hobby is a free frontend option, subject to its published Hobby
  limits and account rules.
- Railway Free can host a small Node backend within its $5 monthly usage credit
  and no-card/no-subscription model, but Railway currently documents sleep after
  5–10 minutes without outbound traffic and a 1 vCPU/0.5 GB per-service limit.
  That is unsuitable for a dependable persistent speech server and may be too
  constrained for DreamLine's Node footprint depending on usage.
- Hugging Face free/ZeroGPU options are not a persistent Realtime WebSocket
  replacement: compute Spaces require a paid plan unless a ZeroGPU exception
  applies, ZeroGPU is Gradio-only and quota-limited, and free hardware can sleep.
- Render Free spins down after 15 minutes, has ephemeral local storage, and
  publishes production limitations.

No option verified here is a guaranteed, no-card, always-on, persistent
WebSocket voice inference host with enough resources for the heavy pipeline.
Do not substitute a trial or paid upgrade by omission. If no qualifying voice
host exists, use the frontend browser-native speech-recognition/speech-synthesis
fallback and clearly label browser/provider behavior as device/browser dependent.

No option found meets **all** of: no payment method/billing, persistent
WebSocket service, sufficient CPU/GPU and memory for the models, and reliable
always-on inference.

| Option | Relevant published limit | Result |
|---|---|---|
| Hugging Face ZeroGPU | Free accounts may host up to two Gradio ZeroGPU Spaces and receive five GPU minutes/day. ZeroGPU is Gradio-only and allocates GPU for bounded function calls. | Useful for a short demonstration, not this persistent Realtime WebSocket service. |
| Hugging Face CPU Basic Spaces | 2 vCPU/16 GB RAM; free hardware sleeps after idle. Creating a compute Space requires a paid account plan. | Enough memory for experimenting with `config-small`, but does not meet the no-billing requirement or reliable always-on service requirement. |
| Render Free Web Service | WebSockets work, but instances have 512 MB RAM, sleep after 15 minutes without inbound traffic, and use ephemeral disk. | Insufficient for the selected models and persistent model cache. |
| Cloudflare Workers Free | WebSockets are supported; each isolate has 128 MB memory and 10 ms CPU per request. | Suitable for a signaling/proxy layer, not speech-model inference. |
| Google Colab Free | GPU/TPU availability is temporary; the free managed runtime prohibits using it as a web service or remote proxy and can terminate sessions. | Not a deployable voice host. |
| Oracle Cloud Always Free A1 | 2 OCPUs, 12 GB RAM, and free block storage in the home region; idle instances can be reclaimed. Signup requires a credit/debit card for verification and may place a temporary hold. | Closest persistent free VM for a CPU experiment, but it does not meet a strict no-card requirement, is below the recommended 16 GB target, and ARM package/model performance must be proven first. |

The software and model licenses do not require a paid inference API. A
dependable remote host with 16 GB RAM/4+ CPU cores (or a suitable GPU for the
primary config) is still compute infrastructure; no guaranteed, no-card free
host meeting those requirements was found. Do not rely on free notebook sessions
or limited GPU grants for a production voice call.

## iPhone Safari test

1. Deploy the frontend and Node backend on HTTPS and add the frontend's exact
   origin to `CLIENT_ORIGIN`. Keep `LIVE_VOICE_SERVICE_TOKEN` only on the Node
   host and Caddy host.
2. Confirm `/api/v1/voice/status` is available while authenticated.
3. On iPhone, open the deployed frontend in Safari directly (not an embedded
   in-app browser), sign in, and open a chat.
4. Tap the Live Voice control, accept Safari's microphone prompt, and say a
   short test phrase. Confirm the transcript appears, DreamLine replies through
   its existing chat, and audio begins while the answer is being streamed.
5. While a reply is playing, speak again. Confirm the current playback stops,
   the new transcript is handled, and the next answer uses the same conversation.
6. Test mute/unmute, ending and restarting the call, screen lock/backgrounding,
   and reconnect after briefly switching networks. iOS may suspend microphone
   and WebSocket activity in the background; the supported test is with Safari
   foregrounded and the screen awake.

Use headphones for the first interruption test to reduce acoustic echo. Safari
requires HTTPS for microphone access except on localhost. Actual iPhone behavior
must be recorded separately from desktop builds; this workspace has no physical
iPhone attached.

## Test evidence and limitations

Implemented: browser PCM capture/playback, server-VAD events, streamed text
handoff to local TTS, interruption and reconnect handling, DreamLine
function-call delegation, authenticated Node proxy, remote `wss://` service
support with a shared bearer token, and the lower-resource CPU configuration.

Verified in this workspace: frontend TypeScript typecheck, frontend production
bundle, and backend ticket/proxy/environment unit tests. These checks do not
load any speech weights or emulate iOS Safari.

Not yet verified here: model startup on Linux, actual STT accuracy, TTS time to
first audio, barge-in under real microphone input, end-to-end conversational
context against a configured DreamLine AI provider, or physical iPhone Safari.
The installed speech service and any remote host must be tested using the steps
above before claiming live inference works.

Upstream references:
[Speech-to-Speech](https://github.com/huggingface/speech-to-speech),
[hardware and Spaces lifecycle](https://huggingface.co/docs/hub/spaces-overview),
[ZeroGPU quotas and constraints](https://huggingface.co/docs/hub/spaces-zerogpu),
[Render free services](https://render.com/docs/free),
[Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/),
[Colab FAQ](https://research.google.com/colaboratory/faq.html),
[Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
[Oracle account verification](https://www.oracle.com/cloud/free/).
