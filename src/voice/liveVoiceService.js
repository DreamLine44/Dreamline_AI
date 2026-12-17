import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const CLIENT_PROTOCOL = "dreamline.voice.v1";
const DEFAULT_SERVICE_URL = "ws://127.0.0.1:8765/v1/realtime";
const TICKET_TTL_MS = 30_000;
const MAX_AUDIO_FRAME_BYTES = 16 * 1024;
const MAX_CONTROL_FRAME_BYTES = 16 * 1024;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const SESSION_MAX_AGE_MS = 30 * 60 * 1000;
const SESSION_START_TIMEOUT_MS = 20_000;
const ALLOWED_CLIENT_EVENTS = new Set([
  "session.update",
  "conversation.item.create",
  "conversation.item.retrieve",
  "conversation.item.truncate",
  "response.create",
  "response.cancel"
]);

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

function capabilitiesUrl(serviceUrl) {
  const url = new URL(serviceUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/capabilities`;
  return url;
}

export class LiveVoiceService {
  constructor({
    server,
    apiPrefix = "/api/v1",
    clientOrigins = [],
    serviceUrl = DEFAULT_SERVICE_URL,
    serviceToken = "",
    loadUser,
    logger = console,
    WebSocketImpl = WebSocket,
    WebSocketServerImpl = WebSocketServer,
    fetchImpl = globalThis.fetch
  }) {
    if (!server || typeof loadUser !== "function") {
      throw new TypeError("LiveVoiceService requires an HTTP server and a user loader.");
    }
    this.serviceUrl = serviceUrl;
    this.serviceToken = serviceToken;
    this.loadUser = loadUser;
    this.logger = logger;
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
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
    return typeof this.serviceUrl === "string" && this.serviceUrl.length > 0;
  }

  async health() {
    if (!this.configured || typeof this.fetchImpl !== "function") {
      return { configured: this.configured, available: false };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const headers = this.serviceToken ? { authorization: `Bearer ${this.serviceToken}` } : undefined;
      const response = await this.fetchImpl(capabilitiesUrl(this.serviceUrl), { signal: controller.signal, headers });
      if (!response.ok) return { configured: true, available: false };
      const body = await response.json();
      const pipelines = Array.isArray(body?.pipelines) ? body.pipelines : null;
      if (!pipelines || pipelines.length === 0) return { configured: true, available: false };
      return {
        configured: true,
        available: true,
        pipelines: pipelines.length,
        languages: [...new Set(pipelines.flatMap((pipeline) =>
          Array.isArray(pipeline?.conversation?.selectable_languages)
            ? pipeline.conversation.selectable_languages
              .map((language) => language?.code)
              .filter((language) => typeof language === "string")
            : []
        ))]
      };
    } catch {
      return { configured: true, available: false };
    } finally {
      clearTimeout(timer);
    }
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
      ready: false
    };
    this.activeUsers.set(userId, active);
    const upstreamOptions = {
      perMessageDeflate: false,
      maxPayload: 2 * 1024 * 1024
    };
    if (this.serviceToken) upstreamOptions.headers = { authorization: `Bearer ${this.serviceToken}` };
    const upstream = new this.WebSocketImpl(this.serviceUrl, upstreamOptions);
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
        this.logger.warn("Live voice service send failed", { error: error?.message });
        safeClose(client, 1011, "Live voice service connection failed");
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
      sendClient({
        type: "app.error",
        code: "LIVE_START_TIMEOUT",
        message: "The local voice service took too long to start. Check its model status and try again."
      });
      safeClose(client, 1011, "Live session startup timed out");
      safeClose(upstream, 1000, "Live session startup timed out");
    }, SESSION_START_TIMEOUT_MS);
    active.sessionTimer = setTimeout(() => {
      sendClient({
        type: "app.error",
        code: "LIVE_SESSION_LIMIT",
        message: "This voice session reached its 30-minute limit. Start a new session to continue."
      });
      safeClose(client, 1000, "Session duration limit reached");
      safeClose(upstream, 1000, "Session duration limit reached");
    }, SESSION_MAX_AGE_MS);
    active.pingTimer.unref?.();
    active.sessionTimer.unref?.();

    upstream.on("open", () => {
      active.ready = true;
      clearTimeout(active.startTimer);
      sendClient({ type: "app.ready", language });
    });

    upstream.on("message", (data, isBinary) => {
      if (isBinary) {
        safeClose(client, 1011, "Unsupported voice service audio frame");
        return;
      }
      let event;
      try {
        event = JSON.parse(data.toString("utf8"));
      } catch {
        sendClient({
          type: "app.error",
          code: "LIVE_INVALID_SERVICE_EVENT",
          message: "The local voice service returned an invalid event."
        });
        safeClose(client, 1011, "Invalid voice service response");
        return;
      }
      if (event?.type === "session.created") active.ready = true;
      if (event?.type === "error") {
        this.logger.warn("Local live voice request failed", { errorType: event.error?.type });
      }
      sendClient(event);
    });

    upstream.on("error", (error) => {
      this.logger.warn("Local live voice service connection failed", { error: error?.message });
      sendClient({
        type: "app.error",
        code: "LIVE_SERVICE_CONNECTION_FAILED",
        message: "Could not connect to the configured voice service. Check its URL and health."
      });
      safeClose(client, 1011, "Live voice service connection failed");
    });

    upstream.on("close", () => {
      clearSession();
      safeClose(client, 1000, "Live voice service disconnected");
    });

    client.on("message", (data, isBinary) => {
      if (isBinary) {
        if (!active.ready || data.length < 2 || data.length > MAX_AUDIO_FRAME_BYTES || data.length % 2 !== 0) {
          safeClose(client, 1009, "Invalid audio frame");
          safeClose(upstream, 1000, "Invalid client audio");
          return;
        }
        sendProvider({
          type: "input_audio_buffer.append",
          audio: data.toString("base64")
        });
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
        safeClose(client, 1000, "Voice session ended");
        safeClose(upstream, 1000, "Voice session ended");
        return;
      }
      if (!active.ready || typeof event?.type !== "string" || !ALLOWED_CLIENT_EVENTS.has(event.type)) {
        sendClient({ type: "app.error", code: "INVALID_CLIENT_EVENT", message: "The voice client sent an unsupported event." });
        return;
      }
      sendProvider(event);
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
