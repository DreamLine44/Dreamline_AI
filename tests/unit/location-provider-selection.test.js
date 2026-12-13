import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createLocationServices } from "../../src/location/createLocationServices.js";
import { FallbackWeatherService } from "../../src/location/FallbackWeatherService.js";
import { AppError } from "../../src/core/errors/AppError.js";

const logger = { warn() {} };

test("location services use explicitly enabled Google for close places before wider-area providers", () => {
  const defaults = createLocationServices({
    config: { openWeatherEnabled: false, openWeatherApiKey: "" },
    logger
  });
  assert.equal(defaults.weather.provider, "open-meteo");
  assert.equal(defaults.weather.fallbackProvider, null);
  assert.equal(defaults.nearby.provider, null);
  assert.equal(defaults.reverseGeocoder.provider, null);

  const configuredButDisabled = createLocationServices({
    config: {
      geoapifyApiKey: "",
      locationIqApiKey: "locationiq-key",
      locationIqNearbyEnabled: false,
      tomtomApiKey: "tomtom-key",
      googlePlacesEnabled: false
    },
    logger
  });
  assert.equal(configuredButDisabled.nearby.provider, "tomtom");
  assert.equal(configuredButDisabled.nearby.fallbackProvider, null);
  assert.equal(configuredButDisabled.reverseGeocoder.reverseProvider, "locationiq");

  const weatherKeyWithoutOptIn = createLocationServices({
    config: {
      openWeatherEnabled: false,
      openWeatherApiKey: "test-weather-key",
      geoapifyApiKey: "geo-key",
      locationIqApiKey: "locationiq-key",
      locationIqNearbyEnabled: true,
      tomtomApiKey: "tomtom-key",
      googlePlacesEnabled: true,
      googlePlacesApiKey: "google-key"
    },
    logger
  });
  assert.equal(weatherKeyWithoutOptIn.weather.provider, "open-meteo");
  assert.equal(weatherKeyWithoutOptIn.weather.fallbackProvider, null);
  assert.equal(weatherKeyWithoutOptIn.nearby.provider, "google_places");
  assert.equal(weatherKeyWithoutOptIn.nearby.fallbackProvider, "geoapify");
  assert.deepEqual(weatherKeyWithoutOptIn.nearby.providerStatuses.map(({ id, configured }) => [id, configured]), [
    ["google_places", true],
    ["geoapify", true],
    ["locationiq", true],
    ["tomtom", true]
  ]);

  const optedIn = createLocationServices({
    config: { openWeatherEnabled: true, openWeatherApiKey: "test-weather-key", geoapifyApiKey: "test-geo-key" },
    logger
  });
  assert.equal(optedIn.weather.provider, "openweather");
  assert.equal(optedIn.weather.fallbackProvider, "open-meteo");
  assert.equal(optedIn.nearby.provider, "geoapify");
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

test("weather fallbacks do not hide invalid requests or unexpected provider errors", async () => {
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

    assert.equal(fallbackCalls, 0);
  }
});
