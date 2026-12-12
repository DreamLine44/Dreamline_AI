import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createLocationServices } from "../../src/location/createLocationServices.js";
import { FallbackWeatherService } from "../../src/location/FallbackWeatherService.js";
import { FallbackNearbyPlacesService } from "../../src/location/FallbackNearbyPlacesService.js";
import { AppError } from "../../src/core/errors/AppError.js";

const logger = { warn() {} };

test("location services use free defaults and select only explicitly enabled nearby providers", () => {
  const defaults = createLocationServices({
    config: { openWeatherEnabled: false, openWeatherApiKey: "", googlePlacesEnabled: false, googlePlacesApiKey: "" },
    logger
  });
  assert.equal(defaults.weather.provider, "open-meteo");
  assert.equal(defaults.weather.fallbackProvider, null);
  assert.equal(defaults.nearby.provider, "openstreetmap");
  assert.equal(defaults.nearby.fallbackProvider, null);

  const configuredButDisabled = createLocationServices({
    config: { openWeatherEnabled: false, openWeatherApiKey: "", googlePlacesEnabled: false, googlePlacesApiKey: "test-key" },
    logger
  });
  assert.equal(configuredButDisabled.nearby.provider, "openstreetmap");
  assert.equal(configuredButDisabled.nearby.fallbackProvider, null);

  const weatherKeyWithoutOptIn = createLocationServices({
    config: { openWeatherEnabled: false, openWeatherApiKey: "test-weather-key", googlePlacesEnabled: false, googlePlacesApiKey: "" },
    logger
  });
  assert.equal(weatherKeyWithoutOptIn.weather.provider, "open-meteo");
  assert.equal(weatherKeyWithoutOptIn.weather.fallbackProvider, null);

  const optedIn = createLocationServices({
    config: { openWeatherEnabled: true, openWeatherApiKey: "test-weather-key", googlePlacesEnabled: true, googlePlacesApiKey: "test-places-key" },
    logger
  });
  assert.equal(optedIn.weather.provider, "openweather");
  assert.equal(optedIn.weather.fallbackProvider, "open-meteo");
  assert.equal(optedIn.nearby.provider, "google_places");
  assert.equal(optedIn.nearby.fallbackProvider, "openstreetmap");
});

test("weather provider failures use the free fallback and identify the actual data source", async () => {
  const warnings = [];
  const service = new FallbackWeatherService({
    primary: {
      id: "openweather",
      configured: true,
      async currentWeather() {
        throw new AppError("quota", 429, "WEATHER_RATE_LIMITED");
      }
    },
    fallback: {
      id: "open-meteo",
      configured: true,
      async currentWeather() {
        return { provider: "open-meteo", temperatureC: 20 };
      }
    },
    logger: { warn: (...args) => warnings.push(args) }
  });

  assert.deepEqual(await service.currentWeather({ latitude: 0, longitude: 0 }), {
    provider: "open-meteo",
    temperatureC: 20
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1].errorCode, "WEATHER_RATE_LIMITED");
});

test("nearby provider failures fall back with result provenance and log the transition", async () => {
  const warnings = [];
  const service = new FallbackNearbyPlacesService({
    primary: {
      provider: "google_places",
      async searchNearby() {
        throw new AppError("quota", 429, "GOOGLE_PLACES_RATE_LIMITED");
      }
    },
    fallback: {
      provider: "openstreetmap",
      async searchNearby() {
        return { provider: "openstreetmap", results: [] };
      }
    },
    logger: { warn: (...args) => warnings.push(args) }
  });

  assert.deepEqual(await service.searchNearby({ category: "food" }), {
    provider: "openstreetmap",
    results: []
  });
  assert.equal(service.provider, "google_places");
  assert.equal(service.fallbackProvider, "openstreetmap");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1].errorCode, "GOOGLE_PLACES_RATE_LIMITED");
});

test("fallbacks do not hide invalid requests or unexpected provider errors", async () => {
  for (const error of [
    new AppError("invalid input", 400, "INVALID_LOCATION"),
    new AppError("cancelled", 499, "REQUEST_CANCELLED"),
    new Error("unexpected programming error")
  ]) {
    let fallbackCalls = 0;
    const weather = new FallbackWeatherService({
      primary: {
        id: "openweather",
        configured: true,
        async currentWeather() {
          throw error;
        }
      },
      fallback: {
        id: "open-meteo",
        configured: true,
        async currentWeather() {
          fallbackCalls++;
          return {};
        }
      },
      logger
    });
    await assert.rejects(weather.currentWeather({ latitude: 0, longitude: 0 }), (actual) => actual === error);

    const places = new FallbackNearbyPlacesService({
      primary: {
        provider: "google_places",
        async searchNearby() {
          throw error;
        }
      },
      fallback: {
        provider: "openstreetmap",
        async searchNearby() {
          fallbackCalls++;
          return {};
        }
      },
      logger
    });
    await assert.rejects(places.searchNearby({ category: "food" }), (actual) => actual === error);
    assert.equal(fallbackCalls, 0);
  }
});
