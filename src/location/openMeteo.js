import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";

const API_URL = "https://api.open-meteo.com/v1/forecast";
const WEATHER_CODES = new Map([
  [0, "Clear sky"], [1, "Mainly clear"], [2, "Partly cloudy"], [3, "Overcast"],
  [45, "Fog"], [48, "Rime fog"], [51, "Light drizzle"], [53, "Drizzle"], [55, "Dense drizzle"],
  [56, "Light freezing drizzle"], [57, "Freezing drizzle"], [61, "Light rain"], [63, "Rain"],
  [65, "Heavy rain"], [66, "Light freezing rain"], [67, "Freezing rain"], [71, "Light snow"],
  [73, "Snow"], [75, "Heavy snow"], [77, "Snow grains"], [80, "Light rain showers"],
  [81, "Rain showers"], [82, "Heavy rain showers"], [85, "Snow showers"], [86, "Heavy snow showers"],
  [95, "Thunderstorm"], [96, "Thunderstorm with hail"], [99, "Thunderstorm with heavy hail"]
]);

function validateCoordinates(latitude, longitude) {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
      || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new AppError("Valid device coordinates are required for local weather.", 400, "INVALID_LOCATION");
  }
}

function weatherLabel(code) {
  return WEATHER_CODES.get(code) ?? "Weather conditions unavailable";
}

function validateCurrent(current) {
  if (
    typeof current?.time !== "string" ||
    !Number.isFinite(Date.parse(current.time)) ||
    !Number.isFinite(current.temperature_2m) ||
    !Number.isFinite(current.apparent_temperature) ||
    !Number.isFinite(current.relative_humidity_2m) ||
    !Number.isFinite(current.wind_speed_10m) ||
    !Number.isFinite(current.weather_code)
  ) {
    throw new AppError("Open-Meteo returned incomplete current weather data.", 502, "WEATHER_INVALID_RESPONSE");
  }
  return current;
}

function parseProviderTime(value, utcOffsetSeconds) {
  if (typeof value !== "string") return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(value)) return parsed;
  if (!Number.isInteger(utcOffsetSeconds)) return NaN;
  return parsed - utcOffsetSeconds * 1000;
}

export class OpenMeteoService {
  id = "open-meteo";
  displayName = "Open-Meteo";

  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return true;
  }

  async #fetch(latitude, longitude, signal, forecastDays = 1) {
    validateCoordinates(latitude, longitude);
    const url = new URL(API_URL);
    url.search = new URLSearchParams({
      latitude: String(latitude),
      longitude: String(longitude),
      current: "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m",
      hourly: "temperature_2m,weather_code",
      forecast_days: String(forecastDays),
      timezone: "auto"
    });
    try {
      return await fetchProviderJson({
        url: url.href,
        options: { headers: { Accept: "application/json" } },
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
        signal,
        providerName: "Open-Meteo",
        mapHttpError: (status) => new AppError(
          "Open-Meteo could not provide local weather.",
          status === 429 ? 429 : 502,
          status === 429 ? "WEATHER_RATE_LIMITED" : "WEATHER_UNAVAILABLE"
        )
      });
    } catch (error) {
      if (error?.code === "WEB_SEARCH_TIMEOUT") {
        throw new AppError("The weather request timed out. Please try again.", 504, "WEATHER_TIMEOUT");
      }
      if (error?.code === "WEB_SEARCH_FAILED") {
        throw new AppError("The free weather service could not be reached.", 502, "WEATHER_UNAVAILABLE");
      }
      if (error?.code === "REQUEST_CANCELLED") {
        throw new AppError("The weather request was cancelled.", 499, "REQUEST_CANCELLED");
      }
      throw error;
    }
  }

  async currentWeather({ latitude, longitude, signal }) {
    const result = await this.#fetch(latitude, longitude, signal);
    const current = validateCurrent(result?.current);
    const observedAt = parseProviderTime(current.time, result.utc_offset_seconds);
    if (!Number.isFinite(observedAt)) {
      throw new AppError("Open-Meteo returned an invalid local time or timezone offset.", 502, "WEATHER_INVALID_RESPONSE");
    }
    return {
      location: "Near the shared device location",
      countryCode: null,
      observedAt: new Date(observedAt).toISOString(),
      condition: weatherLabel(current.weather_code),
      temperatureC: current.temperature_2m,
      feelsLikeC: current.apparent_temperature,
      humidityPercent: current.relative_humidity_2m,
      windSpeedMetersPerSecond: current.wind_speed_10m / 3.6,
      provider: this.id,
      attribution: "Weather data by Open-Meteo"
    };
  }

  async forecast({ latitude, longitude, signal }) {
    const result = await this.#fetch(latitude, longitude, signal);
    const times = result?.hourly?.time;
    const temperatures = result?.hourly?.temperature_2m;
    const codes = result?.hourly?.weather_code;
    const utcOffsetSeconds = result?.utc_offset_seconds;
    if (!Array.isArray(times) || !Array.isArray(temperatures) || !Array.isArray(codes)
      || (!Number.isInteger(utcOffsetSeconds) && times.some((time) => (
        typeof time === "string" && !(/[zZ]$|[+-]\d{2}:\d{2}$/.test(time))
      )))) {
      throw new AppError("Open-Meteo returned incomplete forecast data.", 502, "WEATHER_INVALID_RESPONSE");
    }
    const now = Date.now();
    const periods = times.flatMap((time, index) => {
      const timestamp = parseProviderTime(time, utcOffsetSeconds);
      if (!Number.isFinite(timestamp) || timestamp < now || !Number.isFinite(temperatures[index])) return [];
      return [{
        at: new Date(timestamp).toISOString(),
        condition: weatherLabel(codes[index]),
        temperatureC: temperatures[index]
      }];
    }).slice(0, 24);
    return {
      location: "Near the shared device location",
      countryCode: null,
      periods,
      provider: this.id,
      attribution: "Weather data by Open-Meteo"
    };
  }
}
