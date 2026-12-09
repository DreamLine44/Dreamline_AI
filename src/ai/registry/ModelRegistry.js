import { Confidence, ModelKind, meetsConfidence } from "../capabilities.js";

// The single source of truth for "which models exist and what can they do".
//
// A model's status is never assumed:
//   available   - seen in the provider's own model list on the last successful discovery
//   unverified  - known only from operator config; discovery has not confirmed it yet
//   unavailable - discovery succeeded but the provider no longer lists it (or reports it inactive)
//   disabled    - excluded by the allowlist/blocklist policy
// Routing uses only "available" models unless a caller explicitly accepts "unverified".

export const ModelStatus = Object.freeze({
  AVAILABLE: "available",
  UNVERIFIED: "unverified",
  UNAVAILABLE: "unavailable",
  DISABLED: "disabled"
});

const globToRegExp = (glob) => new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

export class ModelRegistry {
  #records = new Map();
  #discovery = new Map(); // providerId -> { state, at, errorKind, count }
  #allow;
  #block;
  #defaults;

  constructor({ allowlist = [], blocklist = [], defaults = { slots: {}, providers: {} } } = {}) {
    this.#allow = allowlist.map(globToRegExp);
    this.#block = blocklist.map(globToRegExp);
    this.#defaults = defaults;
  }

  static ref(providerId, modelId) {
    return `${providerId}:${modelId}`;
  }
  // Provider ids never contain ":", model ids may (e.g. OpenRouter ":free"), so split at the first one.
  static parseRef(ref) {
    const i = typeof ref === "string" ? ref.indexOf(":") : -1;
    if (i < 1 || i === ref.length - 1) return null;
    return { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) };
  }

  #blank(providerId, id) {
    return {
      ref: ModelRegistry.ref(providerId, id),
      providerId,
      id,
      displayName: id,
      kind: ModelKind.CHAT,
      contextWindow: undefined,
      maxOutputTokens: undefined,
      capabilities: {},
      tags: [],
      pricing: undefined,
      deprecatesAt: undefined,
      discovered: { seen: false, reportedAvailable: true },
      configured: undefined
    };
  }

  /** Operator-declared model (from the models config). Declares capabilities the provider API doesn't. */
  registerConfigured(def) {
    const ref = ModelRegistry.ref(def.provider, def.id);
    const record = this.#records.get(ref) ?? this.#blank(def.provider, def.id);
    record.configured = {
      displayName: def.displayName,
      kind: def.kind,
      contextWindow: def.contextWindow,
      maxOutputTokens: def.maxOutputTokens,
      capabilities: [...(def.capabilities ?? [])],
      excludeCapabilities: [...(def.excludeCapabilities ?? [])],
      tags: [...(def.tags ?? [])]
    };
    this.#records.set(ref, record);
    return this.get(ref);
  }

  /**
   * Applies a COMPLETE successful model listing from a provider. Anything we knew about from that
   * provider that is not in the listing becomes "unavailable" - old config never keeps a model alive.
   */
  applyDiscovery(providerId, descriptors, { at = Date.now() } = {}) {
    const seen = new Set();
    for (const d of descriptors) {
      const ref = ModelRegistry.ref(providerId, d.id);
      seen.add(ref);
      const record = this.#records.get(ref) ?? this.#blank(providerId, d.id);
      record.displayName = d.displayName;
      record.kind = d.kind;
      record.contextWindow = d.contextWindow;
      record.maxOutputTokens = d.maxOutputTokens;
      record.capabilities = { ...d.capabilities };
      record.pricing = d.pricing;
      record.deprecatesAt = d.deprecatesAt;
      record.discovered = { seen: true, reportedAvailable: d.available, at };
      this.#records.set(ref, record);
    }
    for (const record of this.#records.values()) {
      if (record.providerId === providerId && !seen.has(record.ref)) record.discovered = { seen: false, reportedAvailable: false, at };
    }
    this.#discovery.set(providerId, { state: "ok", at, count: descriptors.length });
  }

  /** A failed discovery changes nothing about models; it only records that we could not verify. */
  markDiscoveryFailed(providerId, errorKind, { at = Date.now() } = {}) {
    const previous = this.#discovery.get(providerId);
    this.#discovery.set(providerId, { state: "failed", at, errorKind, count: previous?.count ?? 0, lastOkAt: previous?.state === "ok" ? previous.at : previous?.lastOkAt });
  }

  discoveryState(providerId) {
    return this.#discovery.get(providerId) ?? { state: "never" };
  }

  #policyAllows(ref) {
    if (this.#block.some((re) => re.test(ref))) return false;
    return this.#allow.length === 0 || this.#allow.some((re) => re.test(ref));
  }

  #view(record) {
    const cfg = record.configured;
    const capabilities = { ...record.capabilities };
    if (cfg) {
      for (const c of cfg.capabilities) capabilities[c] = Confidence.CONFIGURED;
      for (const c of cfg.excludeCapabilities) delete capabilities[c];
    }
    const discoveryState = this.#discovery.get(record.providerId)?.state ?? "never";

    let status;
    let statusReason;
    if (!this.#policyAllows(record.ref)) {
      status = ModelStatus.DISABLED;
      statusReason = "excluded by allowlist/blocklist";
    } else if (record.discovered.seen) {
      status = record.discovered.reportedAvailable ? ModelStatus.AVAILABLE : ModelStatus.UNAVAILABLE;
      statusReason = record.discovered.reportedAvailable ? undefined : "provider reports the model as inactive or deprecated";
    } else if (discoveryState === "ok" || record.discovered.at) {
      status = ModelStatus.UNAVAILABLE;
      statusReason = "not in the provider's model list";
    } else {
      status = ModelStatus.UNVERIFIED;
      statusReason = discoveryState === "failed" ? "provider discovery failed" : "discovery has not run";
    }

    return Object.freeze({
      ref: record.ref,
      providerId: record.providerId,
      id: record.id,
      displayName: cfg?.displayName ?? record.displayName,
      kind: cfg?.kind ?? record.kind,
      contextWindow: cfg?.contextWindow ?? record.contextWindow,
      maxOutputTokens: cfg?.maxOutputTokens ?? record.maxOutputTokens,
      capabilities: Object.freeze(capabilities),
      tags: Object.freeze([...(cfg?.tags ?? [])]),
      pricing: record.pricing,
      deprecatesAt: record.deprecatesAt,
      status,
      statusReason,
      source: cfg && record.discovered.seen ? "both" : cfg ? "configured" : "discovered"
    });
  }

  get(ref) {
    const record = this.#records.get(ref);
    return record ? this.#view(record) : null;
  }

  list({ providerId, status } = {}) {
    const out = [];
    for (const record of this.#records.values()) {
      if (providerId && record.providerId !== providerId) continue;
      const view = this.#view(record);
      if (status && view.status !== status) continue;
      out.push(view);
    }
    return out.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  /**
   * Filters models by what a task needs. This does NOT rank them; scoring (latency, cost, health,
   * preferences) belongs to the router. Only usable models are returned unless includeUnverified.
   */
  find({ require = [], providerIds, kinds = [ModelKind.CHAT], minContextWindow, minConfidence = Confidence.ASSUMED, includeUnverified = false, tags = [], exclude = [] } = {}) {
    const skip = new Set(exclude);
    return this.list().filter((m) => {
      if (skip.has(m.ref)) return false;
      if (m.status !== ModelStatus.AVAILABLE && !(includeUnverified && m.status === ModelStatus.UNVERIFIED)) return false;
      if (providerIds && !providerIds.includes(m.providerId)) return false;
      if (kinds.length && !kinds.includes(m.kind)) return false;
      if (minContextWindow && !(m.contextWindow >= minContextWindow)) return false;
      if (!require.every((cap) => cap in m.capabilities && meetsConfidence(m.capabilities[cap], minConfidence))) return false;
      return tags.every((t) => m.tags.includes(t));
    });
  }

  /** The configured default for a slot ("general", "coding"...) or provider, if it is currently usable. */
  getDefault({ slot, providerId, includeUnverified = false } = {}) {
    const ref = slot ? this.#defaults.slots[slot] : providerId && this.#defaults.providers[providerId] ? ModelRegistry.ref(providerId, this.#defaults.providers[providerId]) : undefined;
    if (!ref) return null;
    const model = this.get(ref);
    if (!model) return null;
    const usable = model.status === ModelStatus.AVAILABLE || (includeUnverified && model.status === ModelStatus.UNVERIFIED);
    return usable ? model : null;
  }

  /**
   * Finds a substitute for a model that is gone or failing: same kind, every required capability
   * (plus everything the original is trusted for, unless `require` is given), at least as much
   * context. By default only trusted (declared/configured) capabilities count, so a fallback can
   * never quietly be a weaker model; pass minConfidence "assumed" to relax that deliberately.
   * Prefers the same provider, then the closest context size. Returns null if nothing fits;
   * callers must then report failure honestly rather than pick an incompatible model.
   */
  findReplacement(ref, { require, minConfidence = Confidence.CONFIGURED, includeUnverified = false, exclude = [] } = {}) {
    const original = this.get(ref);
    if (!original) return null;
    const needed = require ?? Object.entries(original.capabilities).filter(([, conf]) => meetsConfidence(conf, Confidence.CONFIGURED)).map(([cap]) => cap);
    const candidates = this.find({ require: needed, minConfidence, kinds: [original.kind], minContextWindow: original.contextWindow, includeUnverified, exclude: [ref, ...exclude] });
    return (
      candidates.sort((a, b) => {
        const sameA = a.providerId === original.providerId ? 0 : 1;
        const sameB = b.providerId === original.providerId ? 0 : 1;
        if (sameA !== sameB) return sameA - sameB;
        return (a.contextWindow ?? Infinity) - (b.contextWindow ?? Infinity) || a.ref.localeCompare(b.ref);
      })[0] ?? null
    );
  }

  /** Configured default references that point at models this registry does not know. */
  danglingDefaults() {
    const refs = [...Object.values(this.#defaults.slots), ...Object.entries(this.#defaults.providers).map(([p, m]) => ModelRegistry.ref(p, m))];
    return refs.filter((ref) => !this.#records.has(ref));
  }
}
