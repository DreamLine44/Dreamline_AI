import { ErrorKind, ProviderError } from "../errors.js";

const MAX_BUFFER_CHARS = 4 * 1024 * 1024;

// Parses a Server-Sent Events body into { event, data } objects.
// Handles \n, \r\n, multi-line data fields, comment lines (": keep-alive"), events split across
// network chunks and multi-byte characters split across chunks.
export async function* parseSse(body, { onChunk, providerId } = {}) {
  if (!body || typeof body.getReader !== "function") {
    throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId, message: "Streaming response had no readable body." });
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const toEvents = function* (final) {
    // Normalise newlines, but keep a trailing "\r" until we know whether "\n" follows.
    let text = buffer.replace(/\r\n/g, "\n");
    const keepCr = !final && text.endsWith("\r");
    if (keepCr) text = text.slice(0, -1);
    text = text.replace(/\r/g, "\n");
    let start = 0;
    let boundary;
    while ((boundary = text.indexOf("\n\n", start)) !== -1) {
      const event = parseBlock(text.slice(start, boundary));
      if (event) yield event;
      start = boundary + 2;
    }
    let rest = text.slice(start);
    if (final && rest.trim()) {
      const event = parseBlock(rest);
      if (event) yield event;
      rest = "";
    }
    buffer = keepCr ? `${rest}\r` : rest;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk?.();
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_BUFFER_CHARS) {
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId, message: "Streaming event exceeded the maximum size." });
      }
      yield* toEvents(false);
    }
    buffer += decoder.decode();
    yield* toEvents(true);
  } finally {
    try {
      await reader.cancel();
    } catch {
      // already closed
    }
  }
}

function parseBlock(block) {
  let event;
  const data = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
  }
  if (!data.length) return null;
  return { event, data: data.join("\n") };
}
