import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";
import { encodePlusCode } from "./plusCode.js";

const REVERSE_ENDPOINT = "https://nominatim.openstreetmap.org/reverse";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SEARCH_RESULTS = 20;
const applicationRateState = { lastRequestAt: Number.NEGATIVE_INFINITY };

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function safePart(value, maximumLength = 120) {
  return typeof value === "string" && value.trim()
    ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maximumLength)
    : null;
}

function enforceRequestRate(rateLimitState, now) {
  if (now - rateLimitState.lastRequestAt < 1000) {
    throw new AppError("OpenStreetMap's public geocoder allows at most one request per second for this app.", 429, "REVERSE_GEOCODE_RATE_LIMITED");
  }
  rateLimitState.lastRequestAt = now;
}

function distanceMeters(from, to) {
  const radians = (value) => value * Math.PI / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const latitude = radians(from.latitude);
  const nextLatitude = radians(to.latitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(latitude) * Math.cos(nextLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine)));
}

function normalizeNearbyResults(payload, { latitude, longitude, radiusMeters }) {
  if (!Array.isArray(payload)) {
    throw new AppError("Nominatim returned an invalid place-search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  const seen = new Set();
  return payload.flatMap((item) => {
    const placeLatitude = typeof item?.lat === "string" ? Number(item.lat) : item?.lat;
    const placeLongitude = typeof item?.lon === "string" ? Number(item.lon) : item?.lon;
    if (!isCoordinate(placeLatitude, placeLongitude)) return [];
    const distance = distanceMeters({ latitude, longitude }, { latitude: placeLatitude, longitude: placeLongitude });
    if (distance > radiusMeters) return [];

    const address = item.address && typeof item.address === "object" ? item.address : {};
    const displayName = safePart(item.display_name, 240);
    const name = safePart(item.name)
      ?? safePart(address.amenity ?? address.shop ?? address.tourism ?? address.leisure ?? address.office)
      ?? safePart(displayName?.split(",")[0]);
    if (!name) return [];

    const osmType = ["node", "way", "relation"].includes(item.osm_type) ? item.osm_type : null;
    const osmId = Number.isSafeInteger(Number(item.osm_id)) && Number(item.osm_id) > 0
      ? String(Number(item.osm_id))
      : null;
    const key = osmType && osmId
      ? `${osmType}:${osmId}`
      : `${name.toLocaleLowerCase()}|${placeLatitude.toFixed(5)}|${placeLongitude.toFixed(5)}`;
    if (seen.has(key)) return [];
    seen.add(key);

    const mapUrl = new URL("https://www.google.com/maps/search/");
    mapUrl.searchParams.set("api", "1");
    mapUrl.searchParams.set("query", `${name},${placeLatitude},${placeLongitude}`);
    const directionsUrl = new URL("https://www.google.com/maps/dir/");
    directionsUrl.searchParams.set("api", "1");
    directionsUrl.searchParams.set("destination", `${placeLatitude},${placeLongitude}`);

    return [{
      name,
      category: safePart(item.type ?? item.class)?.replace(/_/g, " ") ?? "Place",
      distanceMeters: distance,
      coordinates: { latitude: placeLatitude, longitude: placeLongitude },
      googleMapsUri: mapUrl.href,
      directionsUrl: directionsUrl.href,
      ...(displayName ? { address: displayName } : {}),
      ...(osmType && osmId ? { openStreetMapUrl: `https://www.openstreetmap.org/${osmType}/${osmId}` } : {})
    }];
  }).sort((first, second) => first.distanceMeters - second.distanceMeters).slice(0, MAX_SEARCH_RESULTS);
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
  const neighbourhood = safePart(address.neighbourhood ?? address.suburb ?? address.quarter);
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
    enforceRequestRate(this.rateLimitState, this.now());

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

  async searchNearby({ latitude, longitude, query, radiusMeters, signal, timeoutMs = this.timeoutMs }) {
    if (!isCoordinate(latitude, longitude)) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }
    if (
      typeof query !== "string" ||
      query.length > 100 ||
      query.trim().length < 2 ||
      query.trim().length > 100 ||
      /[\u0000-\u001f\u007f]/.test(query)
    ) {
      throw new AppError("Enter a place name between 2 and 100 characters.", 400, "INVALID_NEARBY_SEARCH");
    }
    if (!Number.isInteger(radiusMeters) || radiusMeters < 1 || radiusMeters > 5000) {
      throw new AppError("Choose a valid place-search radius.", 400, "INVALID_NEARBY_SEARCH");
    }
    if (signal?.aborted) {
      throw new AppError("The place search was cancelled.", 499, "REQUEST_CANCELLED");
    }
    enforceRequestRate(this.rateLimitState, this.now());

    const latitudeDelta = radiusMeters / 111_320;
    const longitudeDelta = Math.min(
      180,
      radiusMeters / (111_320 * Math.max(0.01, Math.abs(Math.cos(latitude * Math.PI / 180))))
    );
    const url = new URL("/search", "https://nominatim.openstreetmap.org");
    url.search = new URLSearchParams({
      q: query.trim(),
      format: "jsonv2",
      limit: String(MAX_SEARCH_RESULTS),
      viewbox: [
        Math.max(-180, longitude - longitudeDelta),
        Math.min(90, latitude + latitudeDelta),
        Math.min(180, longitude + longitudeDelta),
        Math.max(-90, latitude - latitudeDelta)
      ].join(","),
      bounded: "1",
      addressdetails: "1",
      "accept-language": "en"
    }).toString();

    const payload = await fetchProviderJson({
      url: url.href,
      options: {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "DreamLineAI/1.0 (user-requested place search)"
        },
        redirect: "error"
      },
      fetchImpl: this.fetchImpl,
      timeoutMs,
      signal,
      providerName: "Nominatim",
      mapHttpError: (status) => {
        if (status === 429) return new AppError("OpenStreetMap is rate-limiting place searches. Please try again later.", 429, "NEARBY_SEARCH_RATE_LIMITED");
        return new AppError("OpenStreetMap could not search for this place.", 502, "NEARBY_SEARCH_PROVIDER_FAILED");
      }
    });

    const results = normalizeNearbyResults(payload, { latitude, longitude, radiusMeters });
    return {
      provider: "openstreetmap",
      category: query.trim(),
      radiusMeters,
      retrievedAt: new Date(this.now()).toISOString(),
      results,
      attribution: "© OpenStreetMap contributors",
      attributionUrl: "https://www.openstreetmap.org/copyright"
    };
  }
}
