import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "./providerHttp.js";

const API_BASE = "https://api.tavily.com";
const INPUT_MAX = 4000;
const REQUEST_ID_MAX = 200;
const REPORT_MAX = 500000;
const SOURCE_MAX = 100;
const TASK_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function safeSources(value) {
  if (!Array.isArray(value)) {
    throw new AppError("Tavily returned an invalid research result.", 502, "RESEARCH_INVALID_RESPONSE");
  }
  return value.slice(0, SOURCE_MAX).flatMap((source) => {
    const url = safeHttpsUrl(source?.url);
    if (!url || typeof source?.title !== "string") return [];
    return [{ title: source.title.slice(0, 300), url }];
  });
}

export class TavilyResearchService {
  id = "tavily";
  displayName = "Tavily Research";

  constructor({ apiKey = "", fetchImpl = globalThis.fetch, timeoutMs = 12_000 } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async createTask(input, { model = "mini", signal } = {}) {
    if (!this.configured) {
      throw new AppError("Deep research is not configured. Add TAVILY_API_KEY to the server environment.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }
    if (typeof input !== "string" || !input.trim() || input.trim().length > INPUT_MAX) {
      throw new AppError(`Research input must be between 1 and ${INPUT_MAX} characters.`, 400, "INVALID_RESEARCH_INPUT");
    }
    if (!["mini", "pro"].includes(model)) {
      throw new AppError("Research model must be mini or pro.", 400, "INVALID_RESEARCH_MODEL");
    }

    const payload = await this.request("/research", {
      method: "POST",
      body: { input: input.trim(), model, stream: false, citation_format: "numbered" },
      signal
    });
    if (
      typeof payload?.request_id !== "string"
      || !payload.request_id
      || payload.request_id.length > REQUEST_ID_MAX
      || !TASK_STATUSES.has(payload.status)
    ) {
      throw new AppError("Tavily returned an invalid research task.", 502, "RESEARCH_INVALID_RESPONSE");
    }
    return { requestId: payload.request_id, status: payload.status };
  }

  async getTask(requestId, { signal } = {}) {
    if (!this.configured) {
      throw new AppError("Deep research is not configured. Add TAVILY_API_KEY to the server environment.", 503, "DEEP_RESEARCH_UNAVAILABLE");
    }
    if (typeof requestId !== "string" || !requestId || requestId.length > REQUEST_ID_MAX || !/^[A-Za-z0-9._:-]+$/.test(requestId)) {
      throw new AppError("The research task identifier is invalid.", 400, "INVALID_RESEARCH_TASK_ID");
    }

    const payload = await this.request(`/research/${encodeURIComponent(requestId)}`, { signal });
    if (!TASK_STATUSES.has(payload?.status)) {
      throw new AppError("Tavily returned an invalid research status.", 502, "RESEARCH_INVALID_RESPONSE");
    }
    if (payload.status !== "completed") {
      return {
        status: payload.status,
        ...(Number.isFinite(payload.usage?.credits) && payload.usage.credits >= 0
          ? { usageCredits: payload.usage.credits }
          : {})
      };
    }
    if (typeof payload.content !== "string" || !payload.content.trim() || payload.content.length > REPORT_MAX) {
      throw new AppError("Tavily returned an invalid research report.", 502, "RESEARCH_INVALID_RESPONSE");
    }
    return {
      status: "completed",
      report: payload.content,
      sources: safeSources(payload.sources),
      ...(Number.isFinite(payload.usage?.credits) && payload.usage.credits >= 0
        ? { usageCredits: payload.usage.credits }
        : {})
    };
  }

  async request(path, { method = "GET", body, signal } = {}) {
    try {
      return await fetchProviderJson({
        url: `${API_BASE}${path}`,
        options: {
          method,
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        },
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
        signal,
        providerName: "Tavily",
        mapHttpError: (status) => {
          if (status === 401 || status === 403) {
            return new AppError("The Tavily API key was rejected. Check TAVILY_API_KEY.", 502, "RESEARCH_AUTH_FAILED");
          }
          if (status === 429) {
            return new AppError("Tavily rate-limited the research request. Please try again later.", 429, "RESEARCH_RATE_LIMITED");
          }
          if ([432, 433, 402].includes(status)) {
            return new AppError("Tavily rejected the research request because of an account or credit limit.", 429, "RESEARCH_QUOTA_EXCEEDED");
          }
          return new AppError("Tavily could not process the research request.", 502, "RESEARCH_FAILED");
        }
      });
    } catch (error) {
      if (error?.code === "WEB_SEARCH_TIMEOUT") {
        throw new AppError("Tavily research timed out. Please try again.", 504, "RESEARCH_TIMEOUT");
      }
      if (error?.code === "WEB_SEARCH_INVALID_RESPONSE") {
        throw new AppError("Tavily returned an invalid response.", 502, "RESEARCH_INVALID_RESPONSE");
      }
      if (error?.code === "WEB_SEARCH_FAILED") {
        throw new AppError("Tavily could not be reached. Please try again.", 502, "RESEARCH_FAILED");
      }
      if (error?.code === "REQUEST_CANCELLED" || signal?.aborted) {
        throw new AppError("Deep research was cancelled.", 499, "REQUEST_CANCELLED");
      }
      if (error?.isOperational) throw error;
      throw new AppError("Tavily could not be reached. Please try again.", 502, "RESEARCH_FAILED");
    }
  }
}
