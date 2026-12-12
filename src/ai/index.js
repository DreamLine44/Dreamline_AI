import { loadAiConfig } from "../config/aiConfig.js";
import { AiService } from "./AiService.js";
import { HealthMonitor } from "./health/HealthMonitor.js";
import { ModelRegistry } from "./registry/ModelRegistry.js";
import { ProviderRegistry } from "./registry/ProviderRegistry.js";
import { CloudflareProvider } from "./providers/CloudflareProvider.js";
import { GeminiProvider } from "./providers/GeminiProvider.js";
import { GenericOpenAIProvider } from "./providers/GenericOpenAIProvider.js";
import { GroqProvider } from "./providers/GroqProvider.js";
import { OpenRouterProvider } from "./providers/OpenRouterProvider.js";
import { UnoRouterProvider } from "./providers/UnoRouterProvider.js";
import { FallbackExecutor } from "./routing/FallbackExecutor.js";
import { ModelRouter } from "./routing/ModelRouter.js";
import { FreeModelCatalog } from "./free/FreeModelCatalog.js";
import { FreeModelPolicy } from "./free/FreeModelPolicy.js";
import { MemoryUsageStore } from "./usage/stores.js";
import { UsageService } from "./usage/UsageService.js";

/**
 * Builds the whole AI stack from configuration: provider + model registries, health monitoring,
 * routing, fail-over, usage accounting and the central service. Nothing here touches the network;
 * call runtime.providers.discoverModels() to verify what each provider actually offers.
 *
 * Injectable for tests and alternative deployments: fetchImpl, usageStore (defaults to an
 * in-memory store that does NOT persist), clock ({ now, sleep }) and random.
 */
export function createAiRuntime({ config, fetchImpl = globalThis.fetch, logger, usageStore, clock, random } = {}) {
  const cfg = config ?? loadAiConfig(process.env);
  const shared = {
    fetchImpl,
    requestTimeoutMs: cfg.requestTimeoutMs,
    streamIdleTimeoutMs: cfg.streamIdleTimeoutMs,
    discoveryTimeoutMs: cfg.discoveryTimeoutMs
  };

  const models = new ModelRegistry({ allowlist: cfg.models.allowlist, blocklist: cfg.models.blocklist, defaults: cfg.models.defaults });
  for (const def of cfg.models.configured) models.registerConfigured(def);

  const providers = new ProviderRegistry({ models, logger });
  const freeCatalog = new FreeModelCatalog({
    fetchImpl,
    timeoutMs: cfg.discoveryTimeoutMs,
    refreshIntervalMs: cfg.freeOnly.refreshIntervalMs,
    logger
  });
  providers.register(new GroqProvider({ ...cfg.providers.groq, ...shared }));
  providers.register(new GeminiProvider({ ...cfg.providers.gemini, ...shared, freeCatalog }));
  providers.register(new OpenRouterProvider({ ...cfg.providers.openrouter, ...shared }));
  providers.register(new UnoRouterProvider({ ...cfg.providers.unorouter, ...shared, logger }));
  providers.register(new CloudflareProvider({ ...cfg.providers.cloudflare, ...shared, freeCatalog }));
  for (const custom of cfg.customProviders) {
    providers.register(new GenericOpenAIProvider({ id: custom.id, displayName: custom.displayName, baseUrl: custom.baseUrl, apiKey: custom.apiKey || undefined, maxTokensParam: custom.maxTokensParam, imageInput: custom.imageInput, ...shared }));
  }

  const freeModels = new FreeModelPolicy({
    catalog: freeCatalog,
    enabled: cfg.freeOnlyMode,
    logger
  });
  const freeCatalogProviderIds = cfg.freeOnlyMode
    ? providers.configured().map((provider) => provider.id).filter((id) => id === "gemini" || id === "cloudflare")
    : [];
  const readinessRetryMs = Math.min(cfg.modelDiscoveryIntervalMs, 60_000);
  let readinessPromise;
  let lastReadinessAttemptAt = 0;
  const ensureModelsReady = () => {
    const now = clock?.now ? clock.now() : Date.now();
    const undiscoveredProviderIds = providers.configured()
      .filter((provider) => {
        const state = models.discoveryState(provider.id);
        return state.state === "never" || (
          state.state === "failed" && now - state.at >= readinessRetryMs
        );
      })
      .map((provider) => provider.id);
    const catalogState = freeCatalog.describe().providers;
    const undiscoveredCatalogIds = freeCatalogProviderIds.filter((providerId) => {
      const state = catalogState[providerId];
      if (state?.state === "never") return true;
      const lastRefreshAt = Date.parse(state?.lastRefreshAt ?? "");
      return ["failed", "stale"].includes(state?.state)
        && Number.isFinite(lastRefreshAt)
        && now - lastRefreshAt >= readinessRetryMs;
    });

    if (!undiscoveredProviderIds.length && !undiscoveredCatalogIds.length) {
      return readinessPromise ?? Promise.resolve([]);
    }
    if (readinessPromise) return readinessPromise;
    if (lastReadinessAttemptAt && now - lastReadinessAttemptAt < readinessRetryMs) {
      return Promise.resolve([]);
    }

    lastReadinessAttemptAt = now;
    readinessPromise = Promise.all([
      undiscoveredProviderIds.length
        ? providers.discoverModels({ providerIds: undiscoveredProviderIds })
        : Promise.resolve([]),
      undiscoveredCatalogIds.length
        ? freeCatalog.refresh({ providerIds: undiscoveredCatalogIds })
        : Promise.resolve([])
    ]).finally(() => {
      readinessPromise = undefined;
    });
    return readinessPromise;
  };

  const health = new HealthMonitor({
    now: clock?.now ? () => clock.now() : undefined,
    breaker: { failureThreshold: cfg.breaker.failureThreshold, cooldownMs: cfg.breaker.cooldownMs, maxCooldownMs: Math.max(cfg.breaker.cooldownMs * 10, 300_000) }
  });
  const router = new ModelRouter({ models, providers, health, routing: cfg.routing, freePolicy: freeModels });
  const executor = new FallbackExecutor({ health, config: cfg.executor, clock, random, logger });
  const usage = new UsageService({ store: usageStore ?? new MemoryUsageStore(), limits: cfg.usage.limits, logger });
  const service = new AiService({ models, providers, router, executor, usage, logger, ensureModelsReady });

  return Object.freeze({
    config: cfg,
    providers,
    models,
    health,
    router,
    usage,
    service,
    freeModels,
    freeCatalog,
    freeCatalogProviderIds: Object.freeze(freeCatalogProviderIds),
    ensureModelsReady
  });
}
