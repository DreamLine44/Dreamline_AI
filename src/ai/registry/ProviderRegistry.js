import { ErrorKind } from "../errors.js";

// Holds provider adapters and runs model discovery. Adding a provider means registering one more
// adapter here; nothing else changes.
export class ProviderRegistry {
  #providers = new Map();

  constructor({ models, logger = { info() {}, warn() {}, error() {}, debug() {} } }) {
    this.models = models;
    this.logger = logger;
  }

  register(provider) {
    if (this.#providers.has(provider.id)) throw new Error(`Provider "${provider.id}" is already registered.`);
    this.#providers.set(provider.id, provider);
    return provider;
  }
  get(id) {
    return this.#providers.get(id) ?? null;
  }
  list() {
    return [...this.#providers.values()];
  }
  configured() {
    return this.list().filter((p) => p.configured);
  }

  /**
   * Refreshes the model list of every configured provider (or the named ones). Never throws: a
   * provider that fails is recorded as failed and the others still complete.
   */
  async discoverModels({ providerIds, signal } = {}) {
    const targets = this.configured().filter((p) => !providerIds || providerIds.includes(p.id));
    return Promise.all(
      targets.map(async (provider) => {
        try {
          const descriptors = await provider.listModels({ signal });
          this.models.applyDiscovery(provider.id, descriptors);
          this.logger.info("ai_provider_discovery_ok", { providerId: provider.id, models: descriptors.length });
          return { providerId: provider.id, ok: true, count: descriptors.length };
        } catch (error) {
          const kind = error?.kind ?? ErrorKind.UNKNOWN;
          this.models.markDiscoveryFailed(provider.id, kind);
          this.logger.warn("ai_provider_discovery_failed", { providerId: provider.id, errorKind: kind, status: error?.status });
          return { providerId: provider.id, ok: false, errorKind: kind };
        }
      })
    );
  }

  startDiscoveryLoop({ intervalMs, signal, immediate = true } = {}) {
    let timer;
    let initial;
    let running = false;
    const run = async () => {
      if (running) return [];
      running = true;
      try {
        return await this.discoverModels({ signal });
      } finally {
        running = false;
      }
    };
    if (immediate) initial = run();
    timer = setInterval(run, intervalMs);
    timer.unref?.();
    return {
      initial: initial ?? Promise.resolve([]),
      stop: () => {
        if (timer) clearInterval(timer);
        timer = undefined;
      }
    };
  }

  /** Safe summary (no credentials) for diagnostics and future admin endpoints. */
  describe() {
    return this.list().map((provider) => ({ ...provider.describe(), discovery: this.models.discoveryState(provider.id) }));
  }
}
