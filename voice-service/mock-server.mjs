import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";

const host = process.env.MOCK_VOICE_HOST?.trim() || "127.0.0.1";
const port = Number(process.env.MOCK_VOICE_PORT || "8765");
const token = process.env.MOCK_VOICE_TOKEN?.trim() || "";

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("MOCK_VOICE_PORT must be a valid port.");
}

const server = createServer((request, response) => {
  if (request.url !== "/v1/realtime/capabilities") {
    response.writeHead(404).end();
    return;
  }
  if (token && request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    mock: true,
    pipelines: [{
      id: "dreamline-mock",
      conversation: {
        selectable_languages: [{ code: "en" }, { code: "es" }]
      }
    }]
  }));
});

const sockets = new WebSocketServer({ server, path: "/v1/realtime" });

sockets.on("connection", (socket) => {
  let latestText = "";
  let mockRequestSent = false;

  socket.send(JSON.stringify({ type: "session.created" }));

  socket.on("message", (data, isBinary) => {
    if (isBinary) return;
    let event;
    try {
      event = JSON.parse(data.toString("utf8"));
    } catch {
      socket.send(JSON.stringify({ type: "error", error: { type: "invalid_request", message: "Invalid JSON" } }));
      return;
    }

    if (event.type === "session.update") {
      socket.send(JSON.stringify({ type: "session.updated", session: event.session ?? {} }));
      if (!mockRequestSent) {
        mockRequestSent = true;
        setTimeout(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "Hello DreamLine" }));
          socket.send(JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello DreamLine" }));
          socket.send(JSON.stringify({
            type: "response.function_call_arguments.done",
            name: "dreamline_assistant",
            call_id: "mock-call-1",
            arguments: JSON.stringify({ query: "Hello DreamLine" })
          }));
        }, 750);
      }
      return;
    }

    if (event.type === "conversation.item.create") {
      const text = event.item?.content?.find((content) => content.type === "input_text")?.text;
      if (typeof text === "string") latestText = text;
      return;
    }

    if (event.type === "response.create") {
      const responseText = latestText || "Mock voice response.";
      socket.send(JSON.stringify({ type: "response.output_audio_transcript.delta", delta: responseText }));
      const pcm = Buffer.alloc(960).fill(0).toString("base64");
      socket.send(JSON.stringify({ type: "response.output_audio.delta", delta: pcm }));
      socket.send(JSON.stringify({ type: "response.done", response: { status: "completed" } }));
    }
  });
});

server.listen(port, host, () => {
  console.log(`DreamLine mock voice service listening on ws://${host}:${port}/v1/realtime`);
  console.log("This adapter is for local integration only; it does not perform speech recognition or synthesis.");
});
