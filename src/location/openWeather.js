import { AppError } from "../core/errors/AppError.js";

const RESPONSE_MAX_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function validateCoordinates(latitude, longitude) {
  if (
    !isFiniteNumber(latitude) || latitude < -90 || latitude > 90 ||
    !isFiniteNumber(longitude) || longitude < -180 || longitude > 180
  ) {
    throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
  }
}

function parseCurrentWeather(payload) {
  const condition = payload?.weather?.[0];
  const observedAt = new Date(payload?.dt * 1000);
  if (
    typeof payload?.name !== "string" ||
    !payload.name.trim() ||
    !isFiniteNumber(payload?.dt) ||
    !Number.isFinite(observedAt.getTime()) ||
    !isFiniteNumber(payload?.main?.temp) ||
    !isFiniteNumber(payload?.main?.feels_like) ||
    !isFiniteNumber(payload?.main?.humidity) ||
    payload.main.humidity < 0 || payload.main.humidity > 100 ||
    typeof condition?.description !== "string" ||
    !condition.description.trim() ||
    !isFiniteNumber(payload?.wind?.speed) ||
    payload.wind.speed < 0
  ) {
    throw new AppError("OpenWeather returned an invalid weather response.", 502, "WEATHER_INVALID_RESPONSE");
  }

  return {
    location: payload.name.slice(0, 100),
    countryCode: typeof payload.sys?.country === "string" ? payload.sys.country.slice(0, 2) : null,
    observedAt: observedAt.toISOString(),
    condition: condition.description.slice(0, 120),
    temperatureC: payload.main.temp,
    feelsLikeC: payload.main.feels_like,
    humidityPercent: payload.main.humidity,
    windSpeedMetersPerSecond: payload.wind.speed
  };
}

export class OpenWeatherService {
  id = "openweather";
  displayName = "OpenWeather";

  constructor({ apiKey = "", fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async currentWeather({ latitude, longitude }) {
    this.requireConfigured();
    validateCoordinates(latitude, longitude);
    const result = await this.request("/data/2.5/weather", {
      latitude,
      longitude,
      parse: parseCurrentWeather,
      invalidCode: "WEATHER_INVALID_RESPONSE",
      invalidMessage: "OpenWeather returned an invalid weather response.",
      failureMessage: "OpenWeather could not provide local weather."
    });
    return { ...result, provider: this.id, attribution: "Weather data by OpenWeather" };
  }

  async forecast({ latitude, longitude }) {
    this.requireConfigured();
    validateCoordinates(latitude, longitude);
    const result = await this.request("/data/2.5/forecast", {
      latitude,
      longitude,
      extraParams: { cnt: "8" },
      parse: (payload) => parseForecast(payload),
      invalidCode: "WEATHER_INVALID_RESPONSE",
      invalidMessage: "OpenWeather returned an invalid forecast response.",
      failureMessage: "OpenWeather could not provide the weather forecast."
    });
    return { ...result, provider: this.id, attribution: "Weather data by OpenWeather" };
  }

  requireConfigured() {
    if (!this.configured) {
      throw new AppError("Local weather is not configured. Add OPENWEATHER_API_KEY to the server environment.", 503, "WEATHER_UNAVAILABLE");
    }
  }

  async request(path, { latitude, longitude, extraParams = {}, parse, invalidCode, invalidMessage, failureMessage }) {
    const url = new URL(`https://api.openweathermap.org${path}`);
    url.search = new URLSearchParams({
      lat: latitude.toFixed(2),
      lon: longitude.toFixed(2),
      appid: this.apiKey,
      units: "metric",
      ...extraParams
    }).toString();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
        redirect: "error"
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new AppError("The OpenWeather API key was rejected. Check OPENWEATHER_API_KEY.", 502, "WEATHER_AUTH_FAILED");
        }
        if (response.status === 429) {
          throw new AppError("OpenWeather rate-limited the request or the account quota was reached.", 429, "WEATHER_RATE_LIMITED");
        }
        throw new AppError(failureMessage, 502, "WEATHER_PROVIDER_FAILED");
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > RESPONSE_MAX_BYTES) {
        throw new AppError(invalidMessage, 502, invalidCode);
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > RESPONSE_MAX_BYTES) {
        throw new AppError(invalidMessage, 502, invalidCode);
      }
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new AppError(invalidMessage, 502, invalidCode);
      }
      return parse(payload);
    } catch (error) {
      if (error?.isOperational) throw error;
      if (controller.signal.aborted) {
        throw new AppError("The weather request timed out. Please try again.", 504, "WEATHER_TIMEOUT");
      }
      throw new AppError("OpenWeather could not be reached. Please try again.", 502, "WEATHER_PROVIDER_FAILED");
    } finally {
      clearTimeout(timeout);
    }
  }
}

function parseForecast(payload) {
  const entries = Array.isArray(payload?.list) ? payload.list : null;
  if (!entries || entries.length === 0) {
    throw new AppError("OpenWeather returned an invalid forecast response.", 502, "WEATHER_INVALID_RESPONSE");
  }
  const periods = entries.slice(0, 8).flatMap((entry) => {
    const time = new Date(entry?.dt * 1000);
    const condition = entry?.weather?.[0];
    if (
      !isFiniteNumber(entry?.dt) ||
      !Number.isFinite(time.getTime()) ||
      !isFiniteNumber(entry?.main?.temp) ||
      typeof condition?.description !== "string" ||
      !condition.description.trim()
    ) return [];
    return [{
      at: time.toISOString(),
      condition: condition.description.slice(0, 120),
      temperatureC: entry.main.temp
    }];
  });
  if (!periods.length) {
    throw new AppError("OpenWeather returned an invalid forecast response.", 502, "WEATHER_INVALID_RESPONSE");
  }
  return {
    location: typeof payload.city?.name === "string" ? payload.city.name.slice(0, 100) : null,
    countryCode: typeof payload.city?.country === "string" ? payload.city.country.slice(0, 2) : null,
    periods
  };
}
