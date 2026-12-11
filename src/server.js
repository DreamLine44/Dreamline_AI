import { createServer } from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { logger } from "./core/utils/logger.js";
import { describeAiConfig, loadAiConfig } from "./config/aiConfig.js";
import { createAiRuntime } from "./ai/index.js";
import { MongoUsageStore } from "./ai/usage/stores.js";
import { InternetIntelligenceService } from "./research/InternetIntelligence.js";
import { mongoResearchTaskStore } from "./research/researchTask.store.js";
import { DuckDuckGoSearchService } from "./research/duckDuckGoSearch.js";
import { JinaReaderService } from "./research/jinaReader.js";
import { OpenMeteoService } from "./location/openMeteo.js";
import { NominatimReverseGeocodeService } from "./location/nominatimReverseGeocode.js";
import { OpenStreetMapPlacesService } from "./location/openStreetMapPlaces.js";

const app = createApp();
const server = createServer(app);

let shuttingDown = false;
const discoveryAbort = new AbortController();
let discoveryLoop;
let freeModelLoop;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Shutdown requested", { signal });
  discoveryAbort.abort(); // do not let a slow provider hold the process open
  discoveryLoop?.stop();
  freeModelLoop?.stop();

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
  const ai = createAiRuntime({ config: loadAiConfig(process.env, { isProduction: env.isProduction }), logger, usageStore });
  app.locals.ai = ai;
  const jinaReader = new JinaReaderService({ timeoutMs: 12_000 });
  const duckDuckGo = new DuckDuckGoSearchService({
    extractWebsite: (url, options) => jinaReader.extractWebsite(url, options),
    logger
  });
  app.locals.openWeather = new OpenMeteoService();
  app.locals.reverseGeocoder = new NominatimReverseGeocodeService();
  app.locals.openStreetMapPlaces = new OpenStreetMapPlacesService();
  app.locals.nearbyPlaces = app.locals.openStreetMapPlaces;
  app.locals.internetIntelligence = new InternetIntelligenceService({
    webSearchProviders: [duckDuckGo],
    defaultWebSearchProvider: "duckduckgo",
    logger,
    websiteExtractionProviders: [jinaReader],
    defaultWebsiteExtractionProvider: "jina"
  });
  app.locals.researchTaskStore = mongoResearchTaskStore;
  logger.info("AI configuration loaded", describeAiConfig(ai.config));
  for (const warning of ai.config.warnings) logger.warn("AI configuration warning", { warning });

  await connectDatabase();
  // Apply the usage-retention policy to the existing collection; a failure here is not fatal.
  usageStore.syncRetention(ai.config.usage.retentionDays).catch((error) => logger.error("AI usage retention sync failed", { error: error?.message }));
  server.listen(env.port, () => {
    logger.info("Universal AI API listening", { port: env.port, environment: env.nodeEnv });
  });

  // Model discovery talks to external providers, so it never blocks or fails startup.
  if (ai.providers.configured().length) {
    discoveryLoop = ai.providers.startDiscoveryLoop({
      intervalMs: ai.config.freeOnly.discoveryIntervalMs,
      signal: discoveryAbort.signal,
      immediate: ai.config.discoverOnStart
    });
    if (ai.config.discoverOnStart) {
      discoveryLoop.initial
        .then(() => {
          const dangling = ai.models.danglingDefaults();
          if (dangling.length) logger.warn("Configured default models are not known to any provider", { refs: dangling });
        })
        .catch((error) => logger.error("Model discovery crashed", { error: error?.message }));
    }
  }
  freeModelLoop = ai.freeModels;
  ai.freeModels.start({ signal: discoveryAbort.signal });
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
