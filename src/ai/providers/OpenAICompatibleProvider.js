import { ErrorKind, ProviderError, classifyHttpStatus } from "../errors.js";
import { readJson, sendRequest, toProviderError } from "../http/client.js";
import { parseSse } from "../http/sse.js";
import { textOf } from "../request.js";
import { FinishReason, parseToolArguments, providerUsage, unavailableUsage } from "../response.js";
import { BaseProvider } from "./BaseProvider.js";

// Shared implementation of the OpenAI "chat completions" dialect, which Groq, OpenRouter,
// Cloudflare Workers AI, Ollama and many local servers all speak. Subclasses supply URLs,
// headers, the max-tokens parameter name and model-metadata mapping.

export class OpenAICompatibleProvider extends BaseProvider {
  // ---- hooks for subclasses -------------------------------------------------------------
  get maxTokensParam() {
    return "max_tokens";
  }
  chatUrl() {
    throw new Error("chatUrl not implemented");
  }
  modelsUrl() {
    throw new Error("modelsUrl not implemented");
  }
  authHeaders() {
    return {};
  }
  extraBody() {
    return {};
  }
  extractErrorMessage(parsed) {
    const err = parsed?.error;
    if (err && typeof err === "object") return { message: err.message, code: err.code ?? err.type };
    if (typeof err === "string") return { message: err };
    return undefined;
  }
  mapModel() {
    return null;
  }
  parseModelsPage(json) {
    return { models: Array.isArray(json?.data) ? json.data : [], next: undefined };
  }
  extractUsage(json) {
    const u = json?.usage ?? json?.x_groq?.usage;
    if (!u || typeof u !== "object") return null;
    const usage = providerUsage({
      input: u.prompt_tokens ?? u.input_tokens,
      output: u.completion_tokens ?? u.output_tokens,
      total: u.total_tokens,
      reasoning: u.completion_tokens_details?.reasoning_tokens,
      cachedInput: u.prompt_tokens_details?.cached_tokens
    });
    return usage.source === "provider" ? usage : null;
  }
  // ---------------------------------------------------------------------------------------

  #headers(extra = {}) {
    return { "content-type": "application/json", accept: "application/json", ...this.authHeaders(), ...extra };
  }

  buildBody(request, { stream }) {
    const body = { model: request.model, messages: request.messages.map(mapMessage) };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.maxOutputTokens !== undefined) body[this.maxTokensParam] = request.maxOutputTokens;
    if (request.seed !== undefined) body.seed = request.seed;
    if (request.stop?.length) body.stop = request.stop;
    if (request.responseFormat?.type === "json_object") body.response_format = { type: "json_object" };
    if (request.responseFormat?.type === "json_schema") {
      body.response_format = { type: "json_schema", json_schema: { name: request.responseFormat.name, schema: request.responseFormat.schema } };
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
      if (request.toolChoice) {
        body.tool_choice = typeof request.toolChoice === "object" ? { type: "function", function: { name: request.toolChoice.name } } : request.toolChoice;
      }
    }
    if (stream) body.stream = true;
    return { ...body, ...this.extraBody(request, { stream }) };
  }

  async _generate(request, { signal, timeoutMs }) {
    const { response, scope } = await sendRequest({
      fetchImpl: this.fetchImpl,
      url: this.chatUrl(),
      headers: this.#headers(),
      body: this.buildBody(request, { stream: false }),
      timeoutMs,
      signal,
      providerId: this.id,
      secrets: this.secrets,
      extractMessage: (p) => this.extractErrorMessage(p)
    });
    try {
      const json = await readJson(response, { scope, providerId: this.id, secrets: this.secrets });
      return this.#parseCompletion(json);
    } finally {
      scope.dispose();
    }
  }

  // Some providers (OpenRouter notably) report failures inside a 200 response or mid-stream,
  // with an HTTP-like numeric code in the body. Classify those exactly like real statuses.
  #bodyError(error) {
    const info = this.extractErrorMessage({ error }) ?? {};
    const message = info.message ?? "unknown error";
    const status = Number.isInteger(error?.code) ? error.code : undefined;
    return new ProviderError({
      kind: status ? classifyHttpStatus(status, message) : ErrorKind.SERVER_ERROR,
      providerId: this.id,
      status,
      code: info.code === undefined ? undefined : String(info.code),
      message: `${this.displayName} reported an error: ${message}`
    });
  }

  #parseCompletion(json) {
    if (json?.error) throw this.#bodyError(json.error);
    const choice = json?.choices?.[0];
    if (!choice) throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} returned no choices.` });
    if (choice.error) throw this.#bodyError(choice.error);
    const message = choice.message ?? {};
    const toolCalls = (message.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}`,
      name: tc.function?.name ?? "",
      ...parseToolArguments(tc.function?.arguments)
    }));
    return {
      id: json.id,
      text: contentToText(message.content),
      toolCalls,
      finishReason: this.#mapFinish(choice.finish_reason, toolCalls.length > 0),
      usage: this.extractUsage(json) ?? unavailableUsage()
    };
  }

  #mapFinish(reason, hasToolCalls) {
    switch (reason) {
      case "stop":
        return hasToolCalls ? FinishReason.TOOL_CALLS : FinishReason.STOP;
      case "length":
        return FinishReason.LENGTH;
      case "tool_calls":
      case "function_call":
        return FinishReason.TOOL_CALLS;
      case "content_filter":
        return FinishReason.CONTENT_FILTER;
      case "error":
        throw new ProviderError({ kind: ErrorKind.SERVER_ERROR, providerId: this.id, message: `${this.displayName} ended the response with an error.` });
      case null:
      case undefined:
        return hasToolCalls ? FinishReason.TOOL_CALLS : FinishReason.OTHER;
      default:
        return hasToolCalls ? FinishReason.TOOL_CALLS : FinishReason.OTHER;
    }
  }

  async *_stream(request, { signal, timeoutMs, idleTimeoutMs }) {
    const { response, scope } = await sendRequest({
      fetchImpl: this.fetchImpl,
      url: this.chatUrl(),
      headers: this.#headers({ accept: "text/event-stream" }),
      body: this.buildBody(request, { stream: true }),
      timeoutMs,
      signal,
      providerId: this.id,
      secrets: this.secrets,
      extractMessage: (p) => this.extractErrorMessage(p)
    });

    let completed = false;
    try {
      scope.arm(idleTimeoutMs);
      let text = "";
      let id;
      let finish;
      let usage = null;
      let sawDone = false;
      const pending = new Map();

      for await (const evt of parseSse(response.body, { providerId: this.id, onChunk: () => scope.arm(idleTimeoutMs) })) {
        if (evt.data === "[DONE]") {
          sawDone = true;
          break;
        }
        let chunk;
        try {
          chunk = JSON.parse(evt.data);
        } catch (cause) {
          throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} sent a malformed streaming event.`, cause });
        }
        if (chunk.error) throw this.#bodyError(chunk.error);
        id ??= chunk.id;
        const u = this.extractUsage(chunk);
        if (u) {
          usage = u;
          yield { type: "usage", usage: u };
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.error) throw this.#bodyError(choice.error);
        const delta = choice.delta ?? {};
        const piece = contentToText(delta.content);
        if (piece) {
          text += piece;
          yield { type: "text", delta: piece };
        }
        for (const tc of delta.tool_calls ?? []) {
          const index = tc.index ?? 0;
          const acc = pending.get(index) ?? { id: "", name: "", args: "" };
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name ||= tc.function.name;
          if (typeof tc.function?.arguments === "string") acc.args += tc.function.arguments;
          pending.set(index, acc);
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }

      if (!sawDone && !finish) {
        throw new ProviderError({ kind: ErrorKind.INVALID_RESPONSE, providerId: this.id, message: `${this.displayName} ended the stream before finishing the response.` });
      }

      const toolCalls = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, acc]) => ({ id: acc.id || `call_${index}`, name: acc.name, ...parseToolArguments(acc.args) }));
      for (const toolCall of toolCalls) yield { type: "tool_call", toolCall };

      completed = true;
      yield {
        type: "done",
        response: { id, text, toolCalls, finishReason: this.#mapFinish(finish, toolCalls.length > 0), usage: usage ?? unavailableUsage() }
      };
    } catch (error) {
      throw toProviderError(error, { scope, providerId: this.id, secrets: this.secrets });
    } finally {
      if (!completed) scope.cancel(); // consumer stopped early or an error occurred: free the connection
      scope.dispose();
    }
  }

  async _listModels({ signal, timeoutMs }) {
    const out = [];
    let url = this.modelsUrl();
    for (let page = 0; url && page < 25; page += 1) {
      const { response, scope } = await sendRequest({
        fetchImpl: this.fetchImpl,
        url,
        method: "GET",
        headers: this.#headers(),
        timeoutMs,
        signal,
        providerId: this.id,
        secrets: this.secrets,
        extractMessage: (p) => this.extractErrorMessage(p)
      });
      let json;
      try {
        json = await readJson(response, { scope, providerId: this.id, secrets: this.secrets });
      } finally {
        scope.dispose();
      }
      const { models, next } = this.parseModelsPage(json, url);
      for (const raw of models) {
        const descriptor = this.mapModel(raw);
        if (descriptor) out.push(descriptor);
      }
      url = next;
    }
    return out;
  }
}

function mapMessage(message) {
  if (message.role === "system") return { role: "system", content: textOf(message.content) };
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  if (message.role === "assistant") {
    const out = { role: "assistant", content: textOf(message.content) || null };
    if (message.toolCalls?.length) {
      out.tool_calls = message.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
    }
    return out;
  }
  if (typeof message.content === "string") return { role: "user", content: message.content };
  return { role: "user", content: message.content.map(mapPart) };
}

function mapPart(part) {
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.type === "image") return { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
  return { type: "image_url", image_url: { url: part.url } };
}

export function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.type === "text" || p?.text ? (p.text ?? "") : "")).join("");
  return "";
}
