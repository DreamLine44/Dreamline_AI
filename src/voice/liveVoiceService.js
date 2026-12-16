import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const CLIENT_PROTOCOL = "dreamline.voice.v1";
const UPSTREAM_URL = "wss://api.openai.com/v1/live/sessions";
const TICKET_TTL_MS = 30_000;
const MAX_AUDIO_FRAME_BYTES = 16 * 1024;
const MAX_CONTROL_FRAME_BYTES = 8 * 1024;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const MAX_DELEGATIONS = 100;
const MAX_COMMENTARY_LENGTH = 2_000;
const SESSION_MAX_AGE_MS = 30 * 60 * 1000;
const SESSION_START_TIMEOUT_MS = 20_000;

const SESSION_INSTRUCTIONS = `You are the real-time voice interface for DreamLine, not the answer engine. Speak naturally and briefly. For every user statement or request that contains personal information, asks a question, seeks advice, or requests an action, create a client delegation so DreamLine's authenticated conversation assistant can answer using the user's saved conversation and memory. Do not invent personal facts or answer those requests yourself. Only handle a greeting or ask one short clarification when the user's intent is genuinely unclear. Wait for DreamLine's delegated result and communicate it accurately. If the user interrupts or corrects something, prioritize the latest statement.`;

function safeClose(socket, statusCode, reason) {
  if (!socket) return;
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    try {
      socket.close(statusCode, reason);
    } catch {
      socket.terminate();
    }
  }
}

function rejectUpgrade(socket, statusCode, reason) {
  if (socket.destroyed) return;
  const statusText = statusCode === 401
    ? "Unauthorized"
    : statusCode === 403
      ? "Forbidden"
      : statusCode === 409
        ? "Conflict"
        : "Service Unavailable";
  socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function socketProtocols(request) {
  const value = request.headers["sec-websocket-protocol"];
  return typeof value === "string" ? value.split(",").map((protocol) => protocol.trim()) : [];
}

function validLanguage(language) {
  return language === "es-ES" ? "es-ES" : "en-US";
}

export class LiveVoiceService {
  constructor({
    server,
    apiPrefix = "/api/v1",
    clientOrigins = [],
    apiKey = "",
    loadUser,
    logger = console,
    upstreamUrl = UPSTREAM_URL,
    WebSocketImpl = WebSocket,
    WebSocketServerImpl = WebSocketServer
  }) {
    if (!server || typeof loadUser !== "function") {
      throw new TypeError("LiveVoiceService requires an HTTP server and a user loader.");
    }
    this.apiKey = apiKey;
    this.loadUser = loadUser;
    this.logger = logger;
    this.upstreamUrl = upstreamUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.tickets = new Map();
    this.activeUsers = new Map();
    this.allowedOrigins = new Set([
      ...clientOrigins,
      "http://localhost",
      "https://localhost",
      "capacitor://localhost",
      "ionic://localhost"
    ]);
    this.wsServer = new WebSocketServerImpl({
      noServer: true,
      maxPayload: MAX_CONTROL_FRAME_BYTES,
      perMessageDeflate: false,
      handleProtocols: (protocols) => protocols.has(CLIENT_PROTOCOL) ? CLIENT_PROTOCOL : false
    });
    this.upgradePath = `${apiPrefix.replace(/\/+$/, "")}/voice/live`;
    this.onUpgrade = (request, socket, head) => {
      let pathname;
      try {
        pathname = new URL(request.url, "http://localhost").pathname;
      } catch {
        return;
      }
      if (pathname !== this.upgradePath) return;
      void this.acceptUpgrade(request, socket, head).catch((error) => {
        this.logger.error("Live voice upgrade failed", { errorName: error?.name, errorCode: error?.code });
        rejectUpgrade(socket, 503, "Live voice unavailable");
      });
    };
    server.on("upgrade", this.onUpgrade);
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  issueTicket(userId, language = "en-US") {
    if (!this.configured) return null;
    const now = Date.now();
    for (const [ticket, record] of this.tickets) {
      if (record.expiresAt <= now) this.tickets.delete(ticket);
    }
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, {
      userId: String(userId),
      language: validLanguage(language),
      expiresAt: now + TICKET_TTL_MS
    });
    return { ticket, expiresInSeconds: TICKET_TTL_MS / 1000 };
  }

  async acceptUpgrade(request, socket, head) {
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !this.allowedOrigins.has(origin)) {
      rejectUpgrade(socket, 403, "Origin not allowed");
      return;
    }

    const protocols = socketProtocols(request);
    if (!protocols.includes(CLIENT_PROTOCOL)) {
      rejectUpgrade(socket, 401, "Authentication required");
      return;
    }
    const ticketProtocol = protocols.find((protocol) => protocol.startsWith("ticket."));
    const ticket = ticketProtocol?.slice("ticket.".length);
    const record = ticket ? this.tickets.get(ticket) : null;
    if (!record || record.expiresAt <= Date.now()) {
      if (ticket) this.tickets.delete(ticket);
      rejectUpgrade(socket, 401, "Invalid or expired ticket");
      return;
    }
    this.tickets.delete(ticket);

    let user;
    try {
      user = await this.loadUser(record.userId);
    } catch (error) {
      this.logger.error("Live voice account lookup failed", { error: error?.message });
      rejectUpgrade(socket, 401, "Account unavailable");
      return;
    }
    if (!user || user.status !== "active") {
      rejectUpgrade(socket, 401, "Account unavailable");
      return;
    }
    if (socket.destroyed) return;

    const userId = String(user.id ?? record.userId);
    if (this.activeUsers.has(userId)) {
      rejectUpgrade(socket, 409, "A live voice session is already active");
      return;
    }

    this.wsServer.handleUpgrade(request, socket, head, (client) => {
      this.wsServer.emit("connection", client, request);
      try {
        this.startSession(client, userId, record.language);
      } catch (error) {
        this.activeUsers.delete(userId);
        this.logger.error("Live voice session setup failed", { errorName: error?.name, errorCode: error?.code });
        safeClose(client, 1011, "Live voice session setup failed");
      }
    });
  }

  startSession(client, userId, language) {
    const active = {
      client,
      upstream: null,
      pingTimer: null,
      sessionTimer: null,
      startTimer: null,
      clientAlive: true,
      started: false,
      delegations: new Set()
    };
    this.activeUsers.set(userId, active);
    const upstream = new this.WebSocketImpl(this.upstreamUrl, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      perMessageDeflate: false,
      maxPayload: 2 * 1024 * 1024
    });
    active.upstream = upstream;

    const sendClient = (event) => {
      if (client.readyState !== WebSocket.OPEN) return false;
      if (client.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
        safeClose(client, 1013, "Voice connection is too slow");
        return false;
      }
      try {
        client.send(JSON.stringify(event));
        return true;
      } catch (error) {
        this.logger.warn("Live voice client send failed", { error: error?.message });
        safeClose(upstream, 1000, "Client connection failed");
        return false;
      }
    };
    const sendProvider = (event) => {
      if (upstream.readyState !== WebSocket.OPEN) return false;
      if (upstream.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
        safeClose(client, 1013, "Voice connection is too slow");
        return false;
      }
      try {
        upstream.send(JSON.stringify(event));
        return true;
      } catch (error) {
        this.logger.warn("Live voice provider send failed", { error: error?.message });
        safeClose(client, 1011, "Live provider connection failed");
        return false;
      }
    };
    const clearSession = () => {
      clearInterval(active.pingTimer);
      clearTimeout(active.sessionTimer);
      clearTimeout(active.startTimer);
      if (this.activeUsers.get(userId) === active) this.activeUsers.delete(userId);
    };

    active.pingTimer = setInterval(() => {
      if (client.readyState !== WebSocket.OPEN) return;
      if (!active.clientAlive) {
        client.terminate();
        return;
      }
      active.clientAlive = false;
      try {
        client.ping();
      } catch (error) {
        this.logger.warn("Live voice heartbeat failed", { error: error?.message });
        client.terminate();
      }
    }, 25_000);
    active.startTimer = setTimeout(() => {
      sendClient({ type: "app.error", code: "LIVE_START_TIMEOUT", message: "The live voice service took too long to start. Please end the call and try again." });
      safeClose(client, 1011, "Live session startup timed out");
      safeClose(upstream, 1000, "Live session startup timed out");
    }, SESSION_START_TIMEOUT_MS);
    active.sessionTimer = setTimeout(() => {
      sendClient({ type: "app.error", code: "LIVE_SESSION_LIMIT", message: "This voice session reached its 30-minute limit. Start a new session to continue." });
      safeClose(client, 1000, "Session duration limit reached");
      safeClose(upstream, 1000, "Session duration limit reached");
    }, SESSION_MAX_AGE_MS);
    active.pingTimer.unref?.();
    active.sessionTimer.unref?.();

    upstream.on("open", () => {
      sendProvider({
        type: "session.start",
        event_id: randomUUID(),
        session: {
          model: "gpt-live-1.1",
          instructions: `${SESSION_INSTRUCTIONS} Speak in ${language === "es-ES" ? "Spanish" : "English"} unless the user clearly speaks another language.`,
          store: false,
          audio: {
            format: { type: "audio/pcm", rate: 24_000 },
            output: { voice: "marin" }
          },
          delegation: { type: "client", acknowledgement_delay_ms: 700 }
        }
      });
    });

    upstream.on("message", (data, isBinary) => {
      if (isBinary) {
        safeClose(client, 1011, "Unsupported provider audio frame");
        return;
      }
      let event;
      try {
        event = JSON.parse(data.toString("utf8"));
      } catch {
        sendClient({ type: "app.error", code: "LIVE_INVALID_PROVIDER_EVENT", message: "The live voice service returned an invalid event." });
        safeClose(client, 1011, "Invalid provider response");
        return;
      }
      if (event?.type === "session.started") {
        active.started = true;
        clearTimeout(active.startTimer);
        sendClient({ type: "app.ready", sessionId: event.session?.id ?? null });
      } else if (event?.type === "session.delegation.created") {
        const id = event.delegation?.id;
        if (event.delegation?.target === "client" && typeof id === "string" && active.delegations.size < MAX_DELEGATIONS) {
          active.delegations.add(id);
          sendProvider({
            type: "session.thinking.append",
            event_id: randomUUID(),
            delegation_id: id,
            content: ""
          });
        }
      } else if (event?.type === "session.closed") {
        sendClient(event);
        safeClose(client, 1000, "Live session closed");
        return;
      } else if (event?.type === "error") {
        sendClient({
          type: "app.error",
          code: "LIVE_PROVIDER_ERROR",
          message: "The live voice service could not complete this request. End the call and try again."
        });
        return;
      }
      sendClient(event);
    });

    upstream.on("error", (error) => {
      this.logger.warn("Live voice provider connection failed", { error: error?.message });
      sendClient({
        type: "app.error",
        code: "LIVE_PROVIDER_CONNECTION_FAILED",
        message: "Could not connect to the live voice service. Check the server's OpenAI Live configuration and try again."
      });
      safeClose(client, 1011, "Live provider connection failed");
    });

    upstream.on("close", () => {
      clearSession();
      safeClose(client, 1000, "Live provider disconnected");
    });

    client.on("message", (data, isBinary) => {
      if (isBinary) {
        if (!active.started || data.length < 2 || data.length > MAX_AUDIO_FRAME_BYTES || data.length % 2 !== 0) {
          safeClose(client, 1009, "Invalid audio frame");
          safeClose(upstream, 1000, "Invalid client audio");
          return;
        }
        sendProvider({ type: "session.input_audio.append", audio: data.toString("base64") });
        return;
      }
      if (data.length > MAX_CONTROL_FRAME_BYTES) {
        safeClose(client, 1009, "Control message is too large");
        return;
      }
      let event;
      try {
        event = JSON.parse(data.toString("utf8"));
      } catch {
        sendClient({ type: "app.error", code: "INVALID_CLIENT_EVENT", message: "The voice client sent an invalid event." });
        return;
      }
      if (event?.type === "session.close") {
        sendProvider({ type: "session.close" });
        return;
      }
      if (event?.type === "session.input_audio.mute" || event?.type === "session.input_audio.unmute") {
        if (active.started) sendProvider({ type: event.type, event_id: randomUUID() });
        return;
      }
      if (event?.type === "session.commentary.append") {
        const delegationId = event.delegation_id;
        const content = typeof event.content === "string" ? event.content.trim() : "";
        if (
          !active.started ||
          typeof delegationId !== "string" ||
          !active.delegations.has(delegationId) ||
          !content ||
          content.length > MAX_COMMENTARY_LENGTH
        ) {
          sendClient({ type: "app.error", code: "INVALID_DELEGATION_RESULT", message: "The voice response could not be returned to the live session." });
          return;
        }
        if (sendProvider({
          type: "session.commentary.append",
          event_id: randomUUID(),
          delegation_id: delegationId,
          content
        })) active.delegations.delete(delegationId);
      }
    });

    client.on("pong", () => { active.clientAlive = true; });
    client.on("close", () => {
      clearSession();
      safeClose(upstream, 1000, "Client disconnected");
    });
    client.on("error", () => {
      clearSession();
      safeClose(upstream, 1000, "Client connection failed");
    });
  }

  close() {
    this.tickets.clear();
    for (const { client, upstream } of this.activeUsers.values()) {
      safeClose(client, 1001, "Server shutting down");
      safeClose(upstream, 1001, "Server shutting down");
    }
    this.activeUsers.clear();
    this.wsServer.close();
  }
}
