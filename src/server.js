import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { logger } from "./core/utils/logger.js";
import { describeAiConfig, loadAiConfig } from "./config/aiConfig.js";
import { createAiRuntime } from "./ai/index.js";
import { MongoUsageStore } from "./ai/usage/stores.js";
import { createInternetIntelligence } from "./research/createInternetIntelligence.js";
import { mongoResearchTaskStore } from "./research/researchTask.store.js";
import { createLocationServices } from "./location/createLocationServices.js";
import { MongoLocationProviderQuota } from "./location/MongoLocationProviderQuota.js";
import { mongoUserStore } from "./auth/user.store.js";
import { LiveVoiceService } from "./voice/liveVoiceService.js";

const app = createApp();
const server = createServer(app);

let shuttingDown = false;
const discoveryAbort = new AbortController();
let discoveryLoop;
let freeModelLoop;
let liveVoice;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Shutdown requested", { signal });
  discoveryAbort.abort(); // do not let a slow provider hold the process open
  discoveryLoop?.stop();
  freeModelLoop?.stop();
  liveVoice?.close();

  server.close(async (error) => {
    if (error) logger.error("HTTP server close failed", { error: error.message });
    try {
      await disconnectDatabase();
      process.exit(error ? 1 : exitCode);
    } catch (disconnectError) {
      logger.error("Database disconnect failed", { error: disconnectError.message });
      process.exit(1);
    }
  });

  setTimeout(() => {
    logger.error("Graceful shutdown timed out");
    process.exit(1);
  }, 10000).unref();
}

async function start() {
  // Invalid AI configuration (bad URL, malformed models file...) must stop startup loudly.
  const usageStore = new MongoUsageStore();
  liveVoice = new LiveVoiceService({
    server,
    apiPrefix: env.apiPrefix,
    clientOrigins: env.clientOrigins,
    serviceUrl: env.liveVoiceServiceUrl,
    serviceToken: env.liveVoiceServiceToken,
    loadUser: (id) => mongoUserStore.findById(id),
    logger
  });
  app.locals.liveVoice = liveVoice;
  const ai = createAiRuntime({ config: loadAiConfig(process.env, { isProduction: env.isProduction }), logger, usageStore });
  app.locals.ai = ai;
  const locationQuota = new MongoLocationProviderQuota({ config: env });
  app.locals.locationProviderQuota = locationQuota;
  const locationServices = createLocationServices({
    config: env,
    logger,
    quotaStore: locationQuota
  });
  if (env.openWeatherEnabled) {
    logger.warn("OpenWeather is explicitly enabled as the preferred weather provider; check account quotas and billing. Open-Meteo is configured as fallback.");
  }
  if (env.googlePlacesEnabled) {
    logger.warn("Google Places nearby search is enabled and may incur Google Maps Platform charges.");
  }
  if (!env.geoapifyApiKey && !env.locationIqApiKey && !env.tomtomApiKey && !env.googlePlacesEnabled) {
    logger.warn("No nearby-places or reverse-geocoding provider keys are configured; those location lookups will return an explicit unavailable response.");
  }
  if (env.isProduction && env.trustProxy === false) {
    logger.warn("TRUST_PROXY=0 disables forwarded client IPs; verify the trusted proxy hop count for this deployment to keep IP-based rate limits accurate.");
  }
  app.locals.openWeather = locationServices.weather;
  app.locals.reverseGeocoder = locationServices.reverseGeocoder;
  app.locals.nearbyPlaces = locationServices.nearby;
  app.locals.internetIntelligence = createInternetIntelligence({
    config: env,
    logger
  });
  app.locals.researchTaskStore = mongoResearchTaskStore;
  logger.info("AI configuration loaded", describeAiConfig(ai.config));
  for (const warning of ai.config.warnings) logger.warn("AI configuration warning", { warning });

  await connectDatabase();
  await locationQuota.initialize();
  // Apply the usage-retention policy to the existing collection; a failure here is not fatal.
  usageStore.syncRetention(ai.config.usage.retentionDays).catch((error) => logger.error("AI usage retention sync failed", { error: error?.message }));
  server.listen(env.port, () => {
    logger.info("Universal AI API listening", { port: env.port, environment: env.nodeEnv });
  });

  // Model discovery talks to external providers, so it never blocks or fails startup.
  if (ai.providers.configured().length) {
    discoveryLoop = ai.providers.startDiscoveryLoop({
      intervalMs: ai.config.modelDiscoveryIntervalMs,
      signal: discoveryAbort.signal,
      immediate: false
    });
    if (ai.config.discoverOnStart) {
      ai.ensureModelsReady()
        .then(() => {
          const dangling = ai.models.danglingDefaults();
          if (dangling.length) logger.warn("Configured default models are not known to any provider", { refs: dangling });
        })
        .catch((error) => logger.error("Model discovery crashed", { error: error?.message }));
    }
  }
  if (ai.freeCatalogProviderIds.length) {
    freeModelLoop = ai.freeCatalog;
    ai.freeCatalog.start({ signal: discoveryAbort.signal, providerIds: ai.freeCatalogProviderIds });
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// After an unexpected failure the process state is unreliable: log it, stop cleanly, exit non-zero.
process.on("unhandledRejection", (error) => {
  logger.error("Unhandled promise rejection", { error: error?.message, stack: error?.stack });
  shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (error) => {
  logger.error("Uncaught exception", { error: error?.message, stack: error?.stack });
  shutdown("uncaughtException", 1);
});

start().catch((error) => {
  logger.error("Application startup failed", {
    errorName: error?.name,
    errorCode: error?.code,
    ...(env.nodeEnv !== "production" ? { message: error?.message } : {})
  });
  process.exit(1);
});
