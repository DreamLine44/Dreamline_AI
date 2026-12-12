import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";

const GOOGLE_PLACES_URL = "https://places.googleapis.com/v1/places:searchNearby";
const FIELD_MASK = "places.id,places.displayName,places.location,places.formattedAddress";
const MAX_RESULTS = 20;
const RESULT_LIMIT = 20;
const MAX_RADIUS_METERS = 5000;
const CATEGORY_TYPES = {
  pharmacy: ["pharmacy"],
  food: ["restaurant", "cafe", "fast_food_restaurant"],
  groceries: ["supermarket", "convenience_store"],
  fuel: ["gas_station"],
  healthcare: ["hospital", "medical_clinic", "doctor"],
  hospitals: ["hospital"],
  hotels: ["hotel"],
  banks: ["bank"],
  atms: ["atm"],
  shopping: ["shopping_mall", "department_store"],
  parks: ["park", "garden"],
  transit: ["bus_station", "train_station", "transit_station"],
  post_offices: ["post_office"]
};
const GOOGLE_TYPES = Object.freeze({
  ...CATEGORY_TYPES,
  places: [...new Set(Object.values(CATEGORY_TYPES).flat())]
});
const CATEGORY_LABELS = Object.freeze({
  pharmacy: "Pharmacy",
  food: "Food",
  groceries: "Groceries",
  fuel: "Fuel station",
  healthcare: "Healthcare",
  hospitals: "Hospitals",
  hotels: "Hotels and lodging",
  banks: "Banks",
  atms: "ATMs",
  shopping: "Shopping centres",
  parks: "Parks",
  transit: "Public transport",
  post_offices: "Post offices",
  places: "Nearby places"
});

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function distanceMeters(from, to) {
  const radians = (value) => (value * Math.PI) / 180;
  const dLat = radians(to.latitude - from.latitude);
  const dLon = radians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function safeText(value, maximumLength) {
  return typeof value === "string" && value.trim()
    ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maximumLength)
    : null;
}

function createGoogleMapsUrl(placeId, name) {
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set("query", name);
  url.searchParams.set("query_place_id", placeId);
  return url.href;
}

function createDirectionsUrl(placeId, coordinates) {
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("destination", `${coordinates.latitude},${coordinates.longitude}`);
  url.searchParams.set("destination_place_id", placeId);
  return url.href;
}

function normalizeResults(places, category, origin, radiusMeters) {
  if (!Array.isArray(places)) {
    throw new AppError("Google Places returned an invalid nearby-search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  const seen = new Set();
  return places.flatMap((place) => {
    const placeId = safeText(place?.id, 200);
    const name = safeText(place?.displayName?.text, 160);
    const latitude = place?.location?.latitude;
    const longitude = place?.location?.longitude;
    if (!placeId || !name || !isCoordinate(latitude, longitude) || seen.has(placeId)) return [];
    seen.add(placeId);
    const coordinates = { latitude, longitude };
    const distance = distanceMeters(origin, coordinates);
    if (distance > radiusMeters) return [];
    const address = safeText(place.formattedAddress, 240);
    return [{
      name,
      category,
      distanceMeters: distance,
      coordinates,
      googleMapsUri: createGoogleMapsUrl(placeId, name),
      directionsUrl: createDirectionsUrl(placeId, coordinates),
      ...(address ? { address } : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, RESULT_LIMIT);
}

export class GooglePlacesNearbyService {
  provider = "google_places";

  constructor({ apiKey = "", fetchImpl = globalThis.fetch, timeoutMs = 8_000 } = {}) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  async searchNearby({ latitude, longitude, category, radiusMeters = 2000, signal }) {
    if (!this.configured) {
      throw new AppError("Google Places is disabled or not configured.", 503, "NEARBY_SEARCH_UNAVAILABLE");
    }
    if (
      !Object.hasOwn(GOOGLE_TYPES, category) ||
      !isCoordinate(latitude, longitude) ||
      !Number.isInteger(radiusMeters) || radiusMeters < 1 || radiusMeters > MAX_RADIUS_METERS
    ) {
      throw new AppError("Choose a supported place category, radius, and valid coordinates.", 400, "INVALID_NEARBY_SEARCH");
    }

    const categoryLabel = CATEGORY_LABELS[category];
    const payload = await fetchProviderJson({
      url: GOOGLE_PLACES_URL,
      options: {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Goog-Api-Key": this.apiKey,
          "X-Goog-FieldMask": FIELD_MASK
        },
        body: JSON.stringify({
          includedTypes: GOOGLE_TYPES[category],
          maxResultCount: MAX_RESULTS,
          rankPreference: "DISTANCE",
          locationRestriction: {
            circle: {
              center: { latitude, longitude },
              radius: radiusMeters
            }
          }
        })
      },
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      signal,
      providerName: "Google Places",
      mapHttpError(status) {
        if (status === 401 || status === 403) {
          return new AppError("Google Places rejected the API key or project configuration. Check GOOGLE_PLACES_API_KEY and Places API billing/access.", 502, "GOOGLE_PLACES_AUTH_FAILED");
        }
        if (status === 429) {
          return new AppError("Google Places quota or rate limit was reached. Check the project's quotas and billing.", 429, "GOOGLE_PLACES_RATE_LIMITED");
        }
        return new AppError("Google Places could not complete the nearby search.", 502, "GOOGLE_PLACES_FAILED");
      }
    });

    const origin = { latitude, longitude };
    return {
      provider: this.provider,
      category: categoryLabel,
      radiusMeters,
      retrievedAt: new Date().toISOString(),
      results: normalizeResults(payload?.places ?? [], categoryLabel, origin, radiusMeters),
      attribution: "Google Maps",
      attributionUrl: "https://maps.google.com/"
    };
  }
}
