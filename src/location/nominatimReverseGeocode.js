import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";
import { encodePlusCode } from "./plusCode.js";

const REVERSE_ENDPOINT = "https://nominatim.openstreetmap.org/reverse";
const REQUEST_TIMEOUT_MS = 10_000;
const applicationRateState = { lastRequestAt: Number.NEGATIVE_INFINITY };

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function safePart(value) {
  return typeof value === "string" && value.trim()
    ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120)
    : null;
}

function normalizeLocation(payload, precise, latitude, longitude) {
  if (!payload || typeof payload !== "object" || !payload.address || typeof payload.address !== "object") {
    throw new AppError("Nominatim returned an invalid location result.", 502, "REVERSE_GEOCODE_INVALID_RESPONSE");
  }
  const address = payload.address;
  const locality = safePart(address.city || address.town || address.village || address.municipality);
  const administrativeArea = safePart(address.county || address.city_district || address.state_district);
  const region = safePart(address.state || address.region || address.province);
  const country = safePart(address.country);
  const road = precise ? safePart(address.road ?? address.pedestrian ?? address.residential) : null;
  const houseNumber = precise ? safePart(address.house_number) : null;
  const street = road
    ? [houseNumber, road].filter(Boolean).join(" ")
    : null;
  const neighbourhood = precise ? safePart(address.neighbourhood ?? address.suburb ?? address.quarter) : null;
  const countryCode = typeof address.country_code === "string" && /^[a-z]{2}$/i.test(address.country_code)
    ? address.country_code.toUpperCase()
    : null;
  const label = [...new Set([street, neighbourhood, locality, administrativeArea, region, country].filter(Boolean))].join(", ");
  if (!label) {
    throw new AppError("No place name was found for these coordinates.", 404, "REVERSE_GEOCODE_NOT_FOUND");
  }

  const plusCode = encodePlusCode(latitude, longitude);
  return {
    label,
    precision: street ? "address" : "area",
    provider: "openstreetmap",
    ...(plusCode ? { plusCode } : {}),
    ...(locality ? { locality } : {}),
    ...(administrativeArea ? { administrativeArea } : {}),
    ...(street ? { street } : {}),
    ...(houseNumber ? { houseNumber } : {}),
    ...(neighbourhood ? { neighbourhood } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    attribution: "© OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright"
  };
}

export class NominatimReverseGeocodeService {
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
    rateLimitState = applicationRateState,
    now = () => Date.now()
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.rateLimitState = rateLimitState;
    this.now = now;
  }

  async reverseGeocode({ latitude, longitude, precise = false, signal, timeoutMs = this.timeoutMs }) {
    if (!isCoordinate(latitude, longitude)) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }
    if (typeof precise !== "boolean") {
      throw new AppError("Precise lookup must be enabled or disabled.", 400, "INVALID_LOCATION_PRECISION");
    }
    if (signal?.aborted) {
      throw new AppError("The location lookup was cancelled.", 499, "REQUEST_CANCELLED");
    }
    const now = this.now();
    if (now - this.rateLimitState.lastRequestAt < 1000) {
      throw new AppError("OpenStreetMap's public geocoder allows at most one request per second for this app.", 429, "REVERSE_GEOCODE_RATE_LIMITED");
    }
    this.rateLimitState.lastRequestAt = now;

    const url = new URL(REVERSE_ENDPOINT);
    url.search = new URLSearchParams({
      format: "jsonv2",
      lat: String(precise ? latitude : Number(latitude.toFixed(3))),
      lon: String(precise ? longitude : Number(longitude.toFixed(3))),
      zoom: precise ? "18" : "14",
      addressdetails: "1",
      "accept-language": "en"
    }).toString();

    const payload = await fetchProviderJson({
      url: url.href,
      options: {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "DreamLineAI/1.0 (user-requested location lookup)"
        },
        redirect: "error"
      },
      fetchImpl: this.fetchImpl,
      timeoutMs,
      signal,
      providerName: "Nominatim",
      mapHttpError: (status) => {
        if (status === 429) return new AppError("OpenStreetMap is rate-limiting location lookups. Please try again later.", 429, "REVERSE_GEOCODE_RATE_LIMITED");
        return new AppError("OpenStreetMap could not look up this location.", 502, "REVERSE_GEOCODE_PROVIDER_FAILED");
      }
    });

    return normalizeLocation(payload, precise, latitude, longitude);
  }
}
