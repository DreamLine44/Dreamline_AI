import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { createVoiceRouter } from "../../src/api/routes/voice.routes.js";
import { LiveVoiceService } from "../../src/voice/liveVoiceService.js";
import { errorHandler } from "../../src/core/middleware/errorHandler.js";

const CLIENT_ORIGIN = "http://localhost:5173";

function waitForMessage(socket, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("Timed out waiting for WebSocket message."));
    }, timeoutMs);
    const onMessage = (data, isBinary) => {
      if (isBinary) return;
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!predicate(event)) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(event);
    };
    socket.on("message", onMessage);
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

test("live voice tickets authenticate one WebSocket session and relay audio and delegation results", async (t) => {
  const providerHttp = createServer();
  const providerPort = await listen(providerHttp);
  const providerWss = new WebSocketServer({ server: providerHttp, path: "/live/sessions" });
  let providerSocket;
  let startedSession;
  let authorization;
  providerWss.on("connection", (socket, req) => {
    providerSocket = socket;
    authorization = req.headers.authorization;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const event = JSON.parse(data.toString());
      if (event.type === "session.start") {
        startedSession = event;
        socket.send(JSON.stringify({ type: "session.started", session: { id: "session-test" } }));
      }
    });
  });

  const appServer = createServer();
  const service = new LiveVoiceService({
    server: appServer,
    apiPrefix: "/api/v1",
    clientOrigins: [CLIENT_ORIGIN],
    apiKey: "test-live-key",
    loadUser: async (id) => ({ id, status: "active" }),
    upstreamUrl: `ws://127.0.0.1:${providerPort}/live/sessions`
  });
  t.after(async () => {
    service.close();
    client.terminate();
    providerSocket?.terminate();
    await new Promise((resolve) => providerWss.close(resolve));
    await new Promise((resolve) => providerHttp.close(resolve));
    await new Promise((resolve) => appServer.close(resolve));
  });

  const port = await listen(appServer);
  const issued = service.issueTicket("user-test", "es-ES");
  assert.ok(issued?.ticket);
  const client = new WebSocket(`ws://127.0.0.1:${port}/api/v1/voice/live`, [
    "dreamline.voice.v1",
    `ticket.${issued.ticket}`
  ], { origin: CLIENT_ORIGIN });
  await new Promise((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  await waitForMessage(client, (event) => event.type === "app.ready");
  assert.equal(authorization, "Bearer test-live-key");
  assert.equal(startedSession.session.model, "gpt-live-1.1");
  assert.match(startedSession.session.instructions, /Spanish/);
  assert.equal(startedSession.session.delegation.type, "client");

  const providerEvents = [];
  providerSocket.on("message", (data, isBinary) => {
    if (!isBinary) providerEvents.push(JSON.parse(data.toString()));
  });
  const audioEventPromise = waitForMessage(providerSocket, (event) => event.type === "session.input_audio.append");
  client.send(Buffer.from([0, 0, 1, 0]), { binary: true });
  const audioEvent = await audioEventPromise;
  assert.equal(Buffer.from(audioEvent.audio, "base64").length, 4);

  providerSocket.send(JSON.stringify({
    type: "session.delegation.created",
    offset_ms: 1000,
    delegation: { id: "delegation-test", target: "client" }
  }));
  await waitForMessage(client, (event) => event.type === "session.delegation.created");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(providerEvents.some((event) => event.type === "session.thinking.append" && event.delegation_id === "delegation-test"));

  client.send(JSON.stringify({
    type: "session.commentary.append",
    delegation_id: "delegation-test",
    content: "La respuesta está lista."
  }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(providerEvents.some((event) =>
    event.type === "session.commentary.append" &&
    event.delegation_id === "delegation-test" &&
    event.content === "La respuesta está lista."
  ));
});

test("live voice upgrade rejects an untrusted origin and expired or reused tickets", async (t) => {
  const server = createServer();
  const service = new LiveVoiceService({
    server,
    apiPrefix: "/api/v1",
    clientOrigins: [CLIENT_ORIGIN],
    apiKey: "test-live-key",
    loadUser: async (id) => ({ id, status: "active" }),
    upstreamUrl: "ws://127.0.0.1:1/live/sessions"
  });
  const port = await listen(server);
  t.after(async () => {
    service.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const issued = service.issueTicket("user-test");
  const rejected = new WebSocket(`ws://127.0.0.1:${port}/api/v1/voice/live`, [
    "dreamline.voice.v1",
    `ticket.${issued.ticket}`
  ], { origin: "https://not-allowed.example" });
  await assert.rejects(new Promise((resolve, reject) => {
    rejected.once("open", resolve);
    rejected.once("error", reject);
  }), /unexpected server response: 403/i);

  const expired = service.issueTicket("user-test");
  const record = service.tickets.get(expired.ticket);
  record.expiresAt = Date.now() - 1;
  assert.equal(service.issueTicket("user-test")?.expiresInSeconds, 30);
  assert.equal(service.tickets.has(expired.ticket), false);
});

test("voice status and session ticket endpoints expose configuration without exposing credentials", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/voice", createVoiceRouter({
    authenticate(req, res, next) {
      req.auth = { userId: "user-test" };
      next();
    },
    resolveService: () => ({
      configured: true,
      issueTicket: (userId, language) => ({ ticket: "one-time-ticket", expiresInSeconds: 30, userId, language })
    })
  }));
  app.use(errorHandler);
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/voice`;
  try {
    const statusResponse = await fetch(`${baseUrl}/status`, { headers: { connection: "close" } });
    const status = await statusResponse.json();
    assert.equal(statusResponse.status, 200);
    assert.deepEqual(status.data, { enabled: true });
    assert.equal(JSON.stringify(status).includes("test-live-key"), false);

    const sessionResponse = await fetch(`${baseUrl}/session`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ language: "es-ES" })
    });
    const session = await sessionResponse.json();
    assert.equal(sessionResponse.status, 201);
    assert.equal(session.data.ticket, "one-time-ticket");
    assert.equal(session.data.userId, "user-test");
  } finally {
    await closeHttpServer(server);
  }

  const disabledApp = express();
  disabledApp.use("/api/v1/voice", createVoiceRouter({
    authenticate(req, res, next) {
      req.auth = { userId: "user-test" };
      next();
    },
    resolveService: () => ({ configured: false })
  }));
  disabledApp.use(errorHandler);
  const disabledServer = disabledApp.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${disabledServer.address().port}/api/v1/voice/session`, {
      method: "POST",
      headers: { connection: "close" }
    });
    const unavailable = await response.json();
    assert.equal(response.status, 503);
    assert.equal(unavailable.error.code, "LIVE_VOICE_UNAVAILABLE");
  } finally {
    await closeHttpServer(disabledServer);
  }
});
