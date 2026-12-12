import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenWeatherService } from "../../src/location/openWeather.js";

const weatherPayload = {
  name: "Dakar",
  sys: { country: "SN" },
  dt: 1733572800,
  weather: [{ description: "few clouds" }],
  main: { temp: 29.5, feels_like: 33.2, humidity: 72 },
  wind: { speed: 4.1 }
};

test("OpenWeather requests metric current weather with rounded coordinates and normalizes results", async () => {
  let requestUrl;
  let requestOptions;
  const service = new OpenWeatherService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return Response.json(weatherPayload);
    }
  });

  const result = await service.currentWeather({ latitude: 14.71673, longitude: -17.46769 });

  assert.equal(requestUrl.origin, "https://api.openweathermap.org");
  assert.equal(requestUrl.pathname, "/data/2.5/weather");
  assert.equal(requestUrl.searchParams.get("lat"), "14.72");
  assert.equal(requestUrl.searchParams.get("lon"), "-17.47");
  assert.equal(requestUrl.searchParams.get("units"), "metric");
  assert.equal(requestUrl.searchParams.get("appid"), "test-key");
  assert.equal(requestOptions.method, "GET");
  assert.equal(requestOptions.redirect, "error");
  assert.ok(requestOptions.signal instanceof AbortSignal);
  assert.deepEqual(result, {
    location: "Dakar",
    countryCode: "SN",
    observedAt: new Date(weatherPayload.dt * 1000).toISOString(),
    condition: "few clouds",
    temperatureC: 29.5,
    feelsLikeC: 33.2,
    humidityPercent: 72,
    windSpeedMetersPerSecond: 4.1,
    provider: "openweather",
    attribution: "Weather data by OpenWeather"
  });
});

test("OpenWeather requires a key and rejects invalid coordinates", async () => {
  await assert.rejects(() => new OpenWeatherService().currentWeather({ latitude: 0, longitude: 0 }), {
    code: "WEATHER_UNAVAILABLE",
    statusCode: 503
  });

  const service = new OpenWeatherService({ apiKey: "test-key" });
  await assert.rejects(() => service.currentWeather({ latitude: 90.01, longitude: 0 }), {
    code: "INVALID_LOCATION",
    statusCode: 400
  });
  await assert.rejects(() => service.currentWeather({ latitude: 0, longitude: NaN }), {
    code: "INVALID_LOCATION",
    statusCode: 400
  });
});

test("OpenWeather maps authentication and malformed response errors safely", async () => {
  const rejected = new OpenWeatherService({
    apiKey: "test-key",
    fetchImpl: async () => new Response(null, { status: 401 })
  });
  await assert.rejects(() => rejected.currentWeather({ latitude: 0, longitude: 0 }), {
    code: "WEATHER_AUTH_FAILED",
    statusCode: 502,
    message: "The OpenWeather API key was rejected. Check OPENWEATHER_API_KEY."
  });

  const malformed = new OpenWeatherService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({ ...weatherPayload, main: { temp: "warm" } })
  });
  await assert.rejects(() => malformed.currentWeather({ latitude: 0, longitude: 0 }), {
    code: "WEATHER_INVALID_RESPONSE",
    statusCode: 502
  });
});

test("OpenWeather times out if the provider does not respond", async () => {
  const service = new OpenWeatherService({
    apiKey: "test-key",
    timeoutMs: 1,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })
  });

  test("OpenWeather returns a bounded metric forecast for rounded coordinates", async () => {
    let requestUrl;
    const service = new OpenWeatherService({
      apiKey: "test-key",
      fetchImpl: async (url) => {
        requestUrl = url;
        return Response.json({
          city: { name: "Dakar", country: "SN" },
          list: [
            { dt: 1733572800, weather: [{ description: "few clouds" }], main: { temp: 29.5 } },
            { dt: 1733583600, weather: [{ description: "clear sky" }], main: { temp: 28.1 } },
            { dt: 1733594400, weather: [{ description: "broken clouds" }], main: { temp: "warm" } }
          ]
        });
      }
    });

    const result = await service.forecast({ latitude: 14.71673, longitude: -17.46769 });
    assert.equal(requestUrl.origin, "https://api.openweathermap.org");
    assert.equal(requestUrl.pathname, "/data/2.5/forecast");
    assert.equal(requestUrl.searchParams.get("lat"), "14.72");
    assert.equal(requestUrl.searchParams.get("lon"), "-17.47");
    assert.equal(requestUrl.searchParams.get("units"), "metric");
    assert.equal(requestUrl.searchParams.get("cnt"), "8");
    assert.equal(result.location, "Dakar");
    assert.equal(result.periods.length, 2);
    assert.equal(result.periods[0].temperatureC, 29.5);
    assert.equal(result.periods[1].condition, "clear sky");
  });

  await assert.rejects(() => service.currentWeather({ latitude: 0, longitude: 0 }), {
    code: "WEATHER_TIMEOUT",
    statusCode: 504
  });
});
