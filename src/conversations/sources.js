import { AppError } from "../core/errors/AppError.js";

const SOURCE_LIMIT = 10;

export function normalizeConversationSources(sources = [], { limit = SOURCE_LIMIT } = {}) {
  if (!Array.isArray(sources)) {
    throw new AppError("Research sources must be an array.", 502, "INVALID_RESEARCH_SOURCES");
  }

  const normalized = [];
  const seen = new Set();
  for (const source of sources) {
    if (normalized.length >= limit) break;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new AppError("A research source is malformed.", 502, "INVALID_RESEARCH_SOURCES");
    }

    let url;
    try {
      url = new URL(source.url);
    } catch {
      throw new AppError("A research source URL is invalid.", 502, "INVALID_RESEARCH_SOURCES");
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new AppError("Research sources must use safe HTTPS URLs.", 502, "INVALID_RESEARCH_SOURCES");
    }

    const normalizedUrl = url.href;
    if (normalizedUrl.length > 2048) {
      throw new AppError("A research source URL is too long.", 502, "INVALID_RESEARCH_SOURCES");
    }
    if (seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);

    const title = typeof source.title === "string" ? source.title.trim() : "";
    if (title.length > 300) {
      throw new AppError("A research source title is too long.", 502, "INVALID_RESEARCH_SOURCES");
    }
    const publishedAt = typeof source.publishedAt === "string" ? source.publishedAt.trim() : "";
    if (publishedAt.length > 100) {
      throw new AppError("A research publication date is too long.", 502, "INVALID_RESEARCH_SOURCES");
    }
    const provider = typeof source.provider === "string" ? source.provider.trim().toLowerCase() : "";
    if (provider && !/^[a-z][a-z0-9_-]{0,63}$/.test(provider)) {
      throw new AppError("A research source provider is invalid.", 502, "INVALID_RESEARCH_SOURCES");
    }
    const retrievedAt = typeof source.retrievedAt === "string" ? source.retrievedAt.trim() : "";
    if (retrievedAt && (!Number.isFinite(Date.parse(retrievedAt)) || retrievedAt.length > 100)) {
      throw new AppError("A research retrieval time is invalid.", 502, "INVALID_RESEARCH_SOURCES");
    }

    normalized.push({
      title: title || url.hostname,
      url: normalizedUrl,
      domain: url.hostname.toLowerCase(),
      ...(publishedAt ? { publishedAt } : {}),
      ...(provider ? { provider } : {}),
      ...(retrievedAt ? { retrievedAt: new Date(retrievedAt).toISOString() } : {})
    });
  }

  return normalized;
}
