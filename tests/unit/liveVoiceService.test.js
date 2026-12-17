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
const SERVICE_TOKEN = "voice-service-token-that-is-at-least-32-characters";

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

test("live voice tickets authenticate one WebSocket session and relay Realtime audio and tool events", async (t) => {
  const providerHttp = createServer();
  const providerPort = await listen(providerHttp);
  const providerWss = new WebSocketServer({ server: providerHttp, path: "/v1/realtime" });
  let providerSocket;
  let providerAuthorization;
  const providerEvents = [];
  providerWss.on("connection", (socket, req) => {
    providerSocket = socket;
    providerAuthorization = req.headers.authorization;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const event = JSON.parse(data.toString());
      providerEvents.push(event);
    });
    socket.send(JSON.stringify({ type: "session.created", session: { id: "session-test" } }));
  });

  const appServer = createServer();
  const service = new LiveVoiceService({
    server: appServer,
    apiPrefix: "/api/v1",
    clientOrigins: [CLIENT_ORIGIN],
    serviceUrl: `ws://127.0.0.1:${providerPort}/v1/realtime`,
    serviceToken: SERVICE_TOKEN,
    loadUser: async (id) => ({ id, status: "active" }),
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
  const createdPromise = waitForMessage(client, (event) => event.type === "session.created");
  await new Promise((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  await waitForMessage(client, (event) => event.type === "app.ready");
  assert.equal((await createdPromise).session.id, "session-test");
  assert.equal(providerAuthorization, `Bearer ${SERVICE_TOKEN}`);

  const updateEventPromise = waitForMessage(providerSocket, (event) => event.type === "session.update");
  client.send(JSON.stringify({ type: "session.update", session: { instructions: "Use Spanish." } }));
  await updateEventPromise;

  const audioEventPromise = waitForMessage(providerSocket, (event) => event.type === "input_audio_buffer.append");
  client.send(Buffer.from([0, 0, 1, 0]), { binary: true });
  const audioEvent = await audioEventPromise;
  assert.equal(Buffer.from(audioEvent.audio, "base64").length, 4);

  const toolEventPromise = waitForMessage(client, (event) => event.type === "response.function_call_arguments.done");
  providerSocket.send(JSON.stringify({
    type: "response.function_call_arguments.done",
    call_id: "call-test",
    name: "dreamline_assistant",
    arguments: "{\"query\":\"¿Qué dijiste?\"}"
  }));
  assert.equal((await toolEventPromise).call_id, "call-test");

  const outputEventPromise = waitForMessage(providerSocket, (event) => event.type === "conversation.item.create");
  client.send(JSON.stringify({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: "call-test", output: "La respuesta está lista." }
  }));
  assert.equal((await outputEventPromise).item.output, "La respuesta está lista.");
  assert.ok(providerEvents.some((event) => event.type === "session.update"));
});

test("live voice upgrade rejects an untrusted origin and expired or reused tickets", async (t) => {
  const server = createServer();
  const service = new LiveVoiceService({
    server,
    apiPrefix: "/api/v1",
    clientOrigins: [CLIENT_ORIGIN],
    serviceUrl: "ws://127.0.0.1:1/v1/realtime",
    loadUser: async (id) => ({ id, status: "active" }),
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

test("live voice health reports configured local pipeline capabilities", async (t) => {
  const server = createServer();
  const service = new LiveVoiceService({
    server,
    serviceUrl: "ws://127.0.0.1:8765/v1/realtime",
    serviceToken: SERVICE_TOKEN,
    loadUser: async (id) => ({ id, status: "active" }),
    fetchImpl: async (url, options) => {
      assert.equal(url.toString(), "http://127.0.0.1:8765/v1/realtime/capabilities");
      assert.equal(options.headers.authorization, `Bearer ${SERVICE_TOKEN}`);
      return {
        ok: true,
        json: async () => ({
          pipelines: [{
            conversation: {
              selectable_languages: [{ code: "en" }, { code: "es" }]
            }
          }]
        })
      };
    }
  });
  await listen(server);
  t.after(async () => {
    service.close();
    await new Promise((resolve) => server.close(resolve));
  });

  assert.deepEqual(await service.health(), {
    configured: true,
    available: true,
    pipelines: 1,
    languages: ["en", "es"]
  });
});

test("voice diagnostics are admin-only and session errors do not expose configuration details", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/voice", createVoiceRouter({
    authenticate(req, res, next) {
      req.auth = { userId: "user-test", role: req.headers["x-test-role"] ?? "user" };
      next();
    },
    resolveService: () => ({
      configured: true,
      health: async () => ({ configured: true, available: true, pipelines: 1, languages: ["en"] }),
      issueTicket: (userId, language) => ({ ticket: "one-time-ticket", expiresInSeconds: 30, userId, language })
    })
  }));
  app.use(errorHandler);
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/voice`;
  try {
    const statusResponse = await fetch(`${baseUrl}/status`, { headers: { connection: "close" } });
    assert.equal(statusResponse.status, 404);

    const adminStatusResponse = await fetch(`${baseUrl}/status`, {
      headers: { connection: "close", "x-test-role": "admin" }
    });
    const status = await adminStatusResponse.json();
    assert.equal(adminStatusResponse.status, 200);
    assert.deepEqual(status.data, { configured: true, available: true, pipelines: 1, languages: ["en"] });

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
    assert.equal(unavailable.error.message, "Live voice is currently unavailable.");
    assert.doesNotMatch(JSON.stringify(unavailable), /LIVE_VOICE_SERVICE_URL/);
  } finally {
    await closeHttpServer(disabledServer);
  }
});
