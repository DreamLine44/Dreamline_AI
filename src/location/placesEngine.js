import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";
import { GooglePlacesNearbyService } from "./googlePlacesNearby.js";

const MAX_RESULTS = 20;
const PROVIDER_COOLDOWN_MS = 5 * 60_000;
const PROVIDER_ATTRIBUTION = Object.freeze({
  geoapify: { label: "Geoapify", attribution: "Powered by Geoapify · © OpenStreetMap contributors", url: "https://www.geoapify.com/" },
  locationiq: { label: "LocationIQ", attribution: "Search by LocationIQ.com · © OpenStreetMap contributors", url: "https://locationiq.com/" },
  tomtom: { label: "TomTom", attribution: "© TomTom", url: "https://www.tomtom.com/" },
  google_places: { label: "Google Places", attribution: "Google Maps", url: "https://maps.google.com/" }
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
const CATEGORY_KEYS = Object.freeze({
  pharmacy: ["commercial.health_and_beauty.pharmacy", "healthcare.pharmacy"],
  food: ["catering.restaurant", "catering.cafe", "catering.fast_food"],
  groceries: ["commercial.supermarket", "commercial.convenience"],
  fuel: ["service.vehicle.fuel"],
  healthcare: ["healthcare"],
  hospitals: ["healthcare.hospital"],
  hotels: ["accommodation"],
  banks: ["service.financial.bank"],
  atms: ["service.financial.atm"],
  shopping: ["commercial.shopping_mall", "commercial.department_store"],
  parks: ["leisure.park"],
  transit: ["public_transport"],
  post_offices: ["service.post.office"],
  places: [
    "accommodation", "catering", "commercial", "healthcare", "leisure.park",
    "public_transport", "service.vehicle.fuel", "service.financial", "service.post.office"
  ]
});
const LOCATIONIQ_TAGS = Object.freeze({
  pharmacy: "pharmacy",
  food: "restaurant",
  groceries: "supermarket",
  fuel: "fuel",
  healthcare: "clinic",
  hospitals: "hospital",
  hotels: "hotel",
  banks: "bank",
  atms: "atm",
  shopping: "mall",
  parks: "park",
  transit: "bus_station",
  post_offices: "post_office"
});
const TOMTOM_QUERIES = Object.freeze({
  pharmacy: "pharmacy",
  food: "restaurant",
  groceries: "supermarket",
  fuel: "gas station",
  healthcare: "clinic",
  hospitals: "hospital",
  hotels: "hotel",
  banks: "bank",
  atms: "ATM",
  shopping: "shopping mall",
  parks: "park",
  transit: "public transport station",
  post_offices: "post office",
  places: "point of interest"
});
const PLACE_CATEGORIES = Object.freeze({
  ...CATEGORY_LABELS
});
const ALLOWED_RADII = Object.freeze([500, 1000, 2000, 5000]);
const CATEGORY_NAMES = Object.freeze({
  accommodation: "Hotels and lodging",
  catering: "Food",
  commercial: "Shopping",
  healthcare: "Healthcare",
  leisure: "Parks",
  public_transport: "Public transport",
  service: "Services"
});

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function distanceMeters(from, to) {
  const radians = (value) => value * Math.PI / 180;
  const deltaLatitude = radians(to.latitude - from.latitude);
  const deltaLongitude = radians(to.longitude - from.longitude);
  const latitude = radians(from.latitude);
  const nextLatitude = radians(to.latitude);
  const haversine = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(latitude) * Math.cos(nextLatitude) * Math.sin(deltaLongitude / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine)));
}

function cleanText(value, maximum = 180) {
  return typeof value === "string" && value.trim()
    ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, maximum)
    : null;
}

function mapsUrl(latitude, longitude) {
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set("query", `${latitude},${longitude}`);
  return url.href;
}

function duplicatePlaceKey(name, latitude, longitude) {
  return `${name.toLowerCase()}|${latitude.toFixed(5)}|${longitude.toFixed(5)}`;
}

function isDuplicate(seen, id, name, latitude, longitude) {
  const locationKey = duplicatePlaceKey(name, latitude, longitude);
  if ((id && seen.has(`id:${id}`)) || seen.has(locationKey)) return true;
  if (id) seen.add(`id:${id}`);
  seen.add(locationKey);
  return false;
}

function mergeProviderResults(providerResults, radiusMeters) {
  const merged = [];
  for (const { provider, results } of providerResults) {
    for (const place of results) {
      const taggedPlace = { ...place, provider, providers: [provider] };
      const normalizedName = place.name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const duplicate = merged.find((existing) =>
        existing.name.toLowerCase().replace(/[^a-z0-9]/g, "") === normalizedName &&
        distanceMeters(existing.coordinates, place.coordinates) <= 50
      );
      if (duplicate) {
        duplicate.providers = [...new Set([...duplicate.providers, provider])];
        if (!duplicate.address && taggedPlace.address) duplicate.address = taggedPlace.address;
        if (!duplicate.website && taggedPlace.website) duplicate.website = taggedPlace.website;
        continue;
      }
      if (place.distanceMeters <= radiusMeters) merged.push(taggedPlace);
    }
  }
  return merged.sort((first, second) => first.distanceMeters - second.distanceMeters).slice(0, MAX_RESULTS);
}

function normalizeGeoapifyPlaces(payload, category, origin, radiusMeters) {
  if (!Array.isArray(payload?.features)) {
    throw new AppError("Geoapify returned an invalid Places response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  const seen = new Set();
  return payload.features.flatMap((feature) => {
    const properties = feature?.properties;
    const name = cleanText(properties?.name ?? properties?.address_line1);
    const latitude = properties?.lat ?? feature?.geometry?.coordinates?.[1];
    const longitude = properties?.lon ?? feature?.geometry?.coordinates?.[0];
    const id = cleanText(properties?.place_id, 256);
    if (!name || !isCoordinate(latitude, longitude) || isDuplicate(seen, id, name, latitude, longitude)) return [];
    const distance = distanceMeters(origin, { latitude, longitude });
    if (distance > radiusMeters) return [];
    const categories = Array.isArray(properties.categories) ? properties.categories : [];
    const mappedCategory = category === "places"
      ? CATEGORY_NAMES[String(categories.find((item) => typeof item === "string") ?? "").split(".")[0]] ?? "Nearby place"
      : CATEGORY_LABELS[category];
    return [{
      name,
      category: mappedCategory,
      distanceMeters: distance,
      coordinates: { latitude, longitude },
      googleMapsUri: mapsUrl(latitude, longitude),
      directionsUrl: mapsUrl(latitude, longitude),
      ...(cleanText(properties.formatted, 240) ? { address: cleanText(properties.formatted, 240) } : {}),
      ...(cleanText(properties.datasource?.raw?.website ?? properties.website, 500)?.startsWith("https://")
        ? { website: cleanText(properties.datasource?.raw?.website ?? properties.website, 500) }
        : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_RESULTS);
}

function normalizeTomTomPlaces(payload, category, origin, radiusMeters) {
  if (!Array.isArray(payload?.results)) {
    throw new AppError("TomTom returned an invalid Search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  const seen = new Set();
  return payload.results.flatMap((item) => {
    const latitude = item?.position?.lat;
    const longitude = item?.position?.lon;
    const name = cleanText(item?.poi?.name ?? item?.address?.freeformAddress);
    const id = cleanText(item?.id);
    if (!name || !isCoordinate(latitude, longitude) || isDuplicate(seen, id, name, latitude, longitude)) return [];
    const distance = distanceMeters(origin, { latitude, longitude });
    if (distance > radiusMeters) return [];
    const address = cleanText(item?.address?.freeformAddress, 240);
    return [{
      name,
      category: CATEGORY_LABELS[category],
      distanceMeters: distance,
      coordinates: { latitude, longitude },
      googleMapsUri: mapsUrl(latitude, longitude),
      directionsUrl: mapsUrl(latitude, longitude),
      ...(address ? { address } : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_RESULTS);
}

function normalizeLocationIqPlaces(payload, category, origin, radiusMeters) {
  if (!Array.isArray(payload)) {
    throw new AppError("LocationIQ returned an invalid Nearby response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  const seen = new Set();
  return payload.flatMap((item) => {
    const latitude = Number(item?.lat);
    const longitude = Number(item?.lon);
    const name = cleanText(item?.name ?? item?.display_name?.split(",")[0]);
    const id = cleanText(item?.place_id);
    if (!name || !isCoordinate(latitude, longitude) || isDuplicate(seen, id, name, latitude, longitude)) return [];
    const distance = distanceMeters(origin, { latitude, longitude });
    if (distance > radiusMeters) return [];
    const address = cleanText(item?.display_name, 240);
    return [{
      name,
      category: CATEGORY_LABELS[category],
      distanceMeters: distance,
      coordinates: { latitude, longitude },
      googleMapsUri: mapsUrl(latitude, longitude),
      directionsUrl: mapsUrl(latitude, longitude),
      ...(address ? { address } : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_RESULTS);
}

function locationFromParts(parts, { provider, precise, countryCode = null }) {
  const locality = cleanText(parts.locality);
  const administrativeArea = cleanText(parts.administrativeArea);
  const region = cleanText(parts.region);
  const country = cleanText(parts.country);
  const road = precise ? cleanText(parts.road) : null;
  const street = road
    ? [cleanText(parts.houseNumber), road].filter(Boolean).join(" ")
    : null;
  const neighbourhood = precise ? cleanText(parts.neighbourhood) : null;
  const label = [...new Set([street, neighbourhood, locality, administrativeArea, region, country].filter(Boolean))].join(", ");
  if (!label) return null;
  return {
    label,
    precision: street ? "address" : "area",
    provider,
    ...(locality ? { locality } : {}),
    ...(administrativeArea ? { administrativeArea } : {}),
    ...(street ? { street } : {}),
    ...(neighbourhood ? { neighbourhood } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    attribution: provider === "geoapify"
      ? "Powered by Geoapify"
      : provider === "locationiq"
        ? "Search by LocationIQ.com"
        : "© TomTom",
    attributionUrl: provider === "geoapify"
      ? "https://www.geoapify.com/"
      : provider === "locationiq"
        ? "https://locationiq.com/"
        : "https://www.tomtom.com/"
  };
}

function areaSpecificity(result) {
  return Number(Boolean(result.neighbourhood)) * 3
    + Number(Boolean(result.locality)) * 2
    + Number(Boolean(result.administrativeArea))
    + Number(Boolean(result.region));
}

function normalizeGeoapifyLocation(payload, precise) {
  const item = payload?.results?.[0] ?? payload?.features?.[0]?.properties;
  if (!item || typeof item !== "object") return null;
  return locationFromParts({
    locality: item.village || item.hamlet || item.town || item.city || item.municipality,
    administrativeArea: item.county ?? item.city_district ?? item.state_district,
    region: item.state ?? item.region ?? item.province,
    country: item.country,
    road: item.street,
    houseNumber: item.housenumber,
    neighbourhood: item.suburb || item.neighbourhood || item.quarter || item.locality
  }, { provider: "geoapify", precise, countryCode: item.country_code?.toUpperCase?.() ?? null });
}

function normalizeLocationIqLocation(payload, precise) {
  const address = payload?.address;
  if (!address || typeof address !== "object") return null;
  return locationFromParts({
    locality: address.village || address.hamlet || address.town || address.city || address.municipality,
    administrativeArea: address.county ?? address.city_district ?? address.state_district,
    region: address.state ?? address.region ?? address.province,
    country: address.country,
    road: address.road ?? address.pedestrian ?? address.residential,
    houseNumber: address.house_number,
    neighbourhood: address.neighbourhood || address.suburb || address.quarter || address.locality
  }, { provider: "locationiq", precise, countryCode: address.country_code?.toUpperCase?.() ?? null });
}

function normalizeTomTomLocation(payload, precise) {
  const item = payload?.addresses?.[0];
  const address = item?.address;
  if (!address || typeof address !== "object") return null;
  return locationFromParts({
    locality: address.municipalitySubdivision || address.localName || address.municipality,
    administrativeArea: address.countrySecondarySubdivision ?? address.countrySubdivisionName,
    region: address.countrySubdivisionName ?? address.countrySubdivision,
    country: address.country,
    road: address.streetName,
    houseNumber: address.streetNumber,
    neighbourhood: address.municipalitySubdivision || address.localName
  }, { provider: "tomtom", precise, countryCode: address.countryCode });
}

function mapHttpError(provider, status) {
  const title = provider === "geoapify" ? "Geoapify" : provider === "locationiq" ? "LocationIQ" : "TomTom";
  if (status === 429) return new AppError(`${title} rate limit or daily quota was reached.`, 429, `${provider.toUpperCase()}_RATE_LIMITED`);
  if (status === 401 || status === 403 || status === 402) {
    return new AppError(`${title} rejected the key or plan access. Check its API access and quota.`, 502, `${provider.toUpperCase()}_AUTH_OR_QUOTA_FAILED`);
  }
  return new AppError(`${title} could not complete the location request.`, 502, `${provider.toUpperCase()}_FAILED`);
}

function cacheCoordinate(value) {
  return Number(value.toFixed(6));
}

export class PlacesEngine {
  constructor({
    config = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = 5000,
    totalTimeoutMs = 12000,
    cacheTtlSeconds = 60,
    defaultRadiusMeters = 1000,
    quotaStore,
    now = () => Date.now(),
    logger = { warn() {} },
    googlePlaces
  } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.totalTimeoutMs = totalTimeoutMs;
    this.cacheTtlMs = cacheTtlSeconds * 1000;
    this.defaultRadiusMeters = defaultRadiusMeters;
    this.quotaStore = quotaStore;
    this.now = now;
    this.logger = logger;
    this.googlePlaces = googlePlaces ?? new GooglePlacesNearbyService({
      apiKey: config.googlePlacesEnabled ? config.googlePlacesApiKey : ""
    });
    this.cache = new Map();
    this.cooldowns = new Map();
  }

  #nearbyProviders(category) {
    return [
      ...(this.config.geoapifyApiKey ? ["geoapify"] : []),
      ...(this.config.locationIqApiKey && this.config.locationIqNearbyEnabled && category !== "places" ? ["locationiq"] : []),
      ...(this.config.tomtomApiKey ? ["tomtom"] : []),
      ...(this.config.googlePlacesEnabled && this.googlePlaces.configured ? ["google_places"] : [])
    ];
  }

  #reverseProviders() {
    return [
      ...(this.config.geoapifyApiKey ? ["geoapify"] : []),
      ...(this.config.locationIqApiKey ? ["locationiq"] : []),
      ...(this.config.tomtomApiKey ? ["tomtom"] : [])
    ];
  }

  get provider() {
    return this.#nearbyProviders("fuel")[0] ?? null;
  }

  get fallbackProvider() {
    return this.#nearbyProviders("fuel")[1] ?? null;
  }

  get reverseProvider() {
    return this.#reverseProviders()[0] ?? null;
  }

  get providerStatuses() {
    return ["geoapify", "locationiq", "tomtom", "google_places"].map((id) => ({
      id,
      configured: id === "geoapify"
        ? Boolean(this.config.geoapifyApiKey)
        : id === "locationiq"
          ? Boolean(this.config.locationIqApiKey && this.config.locationIqNearbyEnabled)
          : id === "tomtom"
            ? Boolean(this.config.tomtomApiKey)
            : Boolean(this.config.googlePlacesEnabled && this.googlePlaces.configured)
    }));
  }

  get reverseProviderStatuses() {
    return ["geoapify", "locationiq", "tomtom"].map((id) => ({
      id,
      configured: id === "geoapify"
        ? Boolean(this.config.geoapifyApiKey)
        : id === "locationiq"
          ? Boolean(this.config.locationIqApiKey)
          : Boolean(this.config.tomtomApiKey)
    }));
  }

  #isCoolingDown(provider) {
    const until = this.cooldowns.get(provider) ?? 0;
    if (until <= this.now()) {
      this.cooldowns.delete(provider);
      return false;
    }
    return true;
  }

  #noteProviderFailure(provider, error) {
    if (
      ["LOCATION_PROVIDER_QUOTA_EXHAUSTED", "LOCATION_PROVIDER_RATE_LIMITED"].includes(error?.code)
      && Number.isFinite(error.cooldownUntil)
    ) {
      this.cooldowns.set(provider, error.cooldownUntil);
    } else if ([401, 403, 429].includes(error?.statusCode) ||
      /AUTH_OR_QUOTA|RATE_LIMITED/.test(error?.code ?? "")) {
      this.cooldowns.set(provider, this.now() + PROVIDER_COOLDOWN_MS);
    }
    this.logger.warn("Location provider failed; trying the next configured provider", {
      provider,
      errorCode: error?.code ?? "LOCATION_PROVIDER_FAILED"
    });
  }

  #cacheGet(key) {
    if (!this.cacheTtlMs) return null;
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  #cacheSet(key, value) {
    if (!this.cacheTtlMs) return;
    this.cache.delete(key);
    this.cache.set(key, { value, expiresAt: this.now() + this.cacheTtlMs });
    while (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value);
  }

  async #fetchJson(provider, url, {
    headers = {},
    signal,
    operation,
    deadline = this.now() + this.totalTimeoutMs
  } = {}) {
    const remainingMs = deadline - this.now();
    if (remainingMs <= 0) {
      throw new AppError("Location providers exceeded the total lookup time budget.", 504, "LOCATION_LOOKUP_TIMEOUT");
    }
    await this.quotaStore?.consume({ provider, operation });
    return fetchProviderJson({
      url,
      options: { method: "GET", headers: { Accept: "application/json", ...headers } },
      fetchImpl: this.fetchImpl,
      timeoutMs: Math.min(this.timeoutMs, remainingMs),
      signal,
      providerName: provider === "geoapify" ? "Geoapify" : provider === "locationiq" ? "LocationIQ" : "TomTom",
      mapHttpError: (status) => mapHttpError(provider, status)
    });
  }

  async #searchGeoapify({ category, latitude, longitude, radiusMeters, signal, deadline }) {
    const url = new URL("/v2/places", this.config.geoapifyBaseUrl ?? "https://api.geoapify.com");
    url.searchParams.set("categories", CATEGORY_KEYS[category].join(","));
    url.searchParams.set("filter", `circle:${longitude},${latitude},${radiusMeters}`);
    url.searchParams.set("bias", `proximity:${longitude},${latitude}`);
    url.searchParams.set("limit", String(MAX_RESULTS));
    url.searchParams.set("lang", "en");
    url.searchParams.set("apiKey", this.config.geoapifyApiKey);
    const payload = await this.#fetchJson("geoapify", url.href, { signal, operation: "nearby", deadline });
    return normalizeGeoapifyPlaces(payload, category, { latitude, longitude }, radiusMeters);
  }

  async #searchLocationIq({ category, latitude, longitude, radiusMeters, signal, deadline }) {
    const tag = LOCATIONIQ_TAGS[category];
    if (!tag) return [];
    const url = new URL("/v1/nearby.php", this.config.locationIqBaseUrl ?? "https://us1.locationiq.com");
    url.search = new URLSearchParams({
      key: this.config.locationIqApiKey,
      lat: String(latitude),
      lon: String(longitude),
      tag,
      radius: String(radiusMeters),
      format: "json"
    }).toString();
    const payload = await this.#fetchJson("locationiq", url.href, { signal, operation: "nearby", deadline });
    return normalizeLocationIqPlaces(payload, category, { latitude, longitude }, radiusMeters);
  }

  async #searchTomTom({ category, latitude, longitude, radiusMeters, signal, deadline }) {
    const baseUrl = this.config.tomtomBaseUrl ?? "https://api.tomtom.com";
    const query = encodeURIComponent(TOMTOM_QUERIES[category]);
    const url = new URL(`/search/2/poiSearch/${query}.json`, baseUrl);
    url.search = new URLSearchParams({
      key: this.config.tomtomApiKey,
      lat: String(latitude),
      lon: String(longitude),
      radius: String(radiusMeters),
      limit: String(MAX_RESULTS),
      language: "en-US"
    }).toString();
    const payload = await this.#fetchJson("tomtom", url.href, { signal, operation: "nearby", deadline });
    return normalizeTomTomPlaces(payload, category, { latitude, longitude }, radiusMeters);
  }

  async #searchGooglePlaces(input) {
    await this.quotaStore?.consume({ provider: "google_places", operation: "nearby" });
    return this.googlePlaces.searchNearby(input);
  }

  async searchNearby({ latitude, longitude, category, radiusMeters = this.defaultRadiusMeters, signal }) {
    if (
      !Object.hasOwn(PLACE_CATEGORIES, category) ||
      !isCoordinate(latitude, longitude) ||
      !Number.isInteger(radiusMeters) || !ALLOWED_RADII.includes(radiusMeters)
    ) {
      throw new AppError("Choose a supported place category, radius, and valid coordinates.", 400, "INVALID_NEARBY_SEARCH");
    }
    const origin = { latitude, longitude };
    const cacheKey = JSON.stringify([
      "nearby", cacheCoordinate(latitude), cacheCoordinate(longitude), category, radiusMeters
    ]);
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;

    const providers = this.#nearbyProviders(category);
    if (!providers.length) {
      throw new AppError("No nearby-places provider is configured. Add a Geoapify or TomTom key, or enable a provider with an eligible plan.", 503, "NEARBY_SEARCH_UNCONFIGURED");
    }

    let lastEmpty;
    let lastError;
    const deadline = this.now() + this.totalTimeoutMs;
    const providerResults = [];
    const attemptedProviders = [];
    for (const provider of providers.filter((id) => id !== "google_places")) {
      if (signal?.aborted) throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
      if (this.#isCoolingDown(provider)) continue;
      try {
        const results = provider === "geoapify"
          ? await this.#searchGeoapify({ category, latitude, longitude, radiusMeters, signal, deadline })
          : provider === "locationiq"
            ? await this.#searchLocationIq({ category, latitude, longitude, radiusMeters, signal, deadline })
            : await this.#searchTomTom({ category, latitude, longitude, radiusMeters, signal, deadline });
        attemptedProviders.push(provider);
        if (results.length) providerResults.push({ provider, results });
        else lastEmpty = { provider, results: [] };
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        lastError = error;
        this.#noteProviderFailure(provider, error);
      }
    }

    const mergedResults = mergeProviderResults(providerResults, radiusMeters);
    if (mergedResults.length) {
      const usedProviders = [...new Set(providerResults.map(({ provider }) => provider))];
      const metadata = usedProviders.map((id) => ({
        id,
        attribution: PROVIDER_ATTRIBUTION[id].attribution,
        attributionUrl: PROVIDER_ATTRIBUTION[id].url
      }));
      const primary = metadata[0];
      const value = {
        provider: primary.id,
        providers: metadata,
        category: CATEGORY_LABELS[category],
        radiusMeters,
        retrievedAt: new Date(this.now()).toISOString(),
        results: mergedResults,
        attribution: metadata.map(({ attribution }) => attribution).join(" · "),
        attributionUrl: primary.attributionUrl
      };
      this.#cacheSet(cacheKey, value);
      return value;
    }

    if (providers.includes("google_places") && !this.#isCoolingDown("google_places")) {
      try {
        const googleResult = await this.#searchGooglePlaces({
          latitude, longitude, category, radiusMeters, signal
        });
        if (googleResult.results.length) {
          const value = {
            ...googleResult,
            providers: [{
              id: "google_places",
              attribution: PROVIDER_ATTRIBUTION.google_places.attribution,
              attributionUrl: PROVIDER_ATTRIBUTION.google_places.url
            }],
            results: googleResult.results.map((place) => ({
              ...place,
              provider: "google_places",
              providers: ["google_places"]
            }))
          };
          return value;
        }
        attemptedProviders.push("google_places");
        lastEmpty = {
          provider: "google_places",
          category: CATEGORY_LABELS[category],
          radiusMeters,
          retrievedAt: new Date(this.now()).toISOString(),
          results: [],
          attribution: PROVIDER_ATTRIBUTION.google_places.attribution,
          attributionUrl: PROVIDER_ATTRIBUTION.google_places.url
        };
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        lastError = error;
        this.#noteProviderFailure("google_places", error);
      }
    }

    if (lastEmpty) {
      const metadata = [...new Set(attemptedProviders)].map((id) => ({
        id,
        attribution: PROVIDER_ATTRIBUTION[id].attribution,
        attributionUrl: PROVIDER_ATTRIBUTION[id].url
      }));
      lastEmpty = {
        ...lastEmpty,
        category: CATEGORY_LABELS[category],
        radiusMeters,
        retrievedAt: new Date(this.now()).toISOString(),
        results: [],
        providers: metadata,
        attribution: metadata.length
          ? metadata.map(({ attribution }) => attribution).join(" · ")
          : lastEmpty.attribution,
        attributionUrl: metadata[0]?.attributionUrl ?? PROVIDER_ATTRIBUTION[lastEmpty.provider].url
      };
      if (lastEmpty.provider !== "google_places") {
        this.#cacheSet(cacheKey, lastEmpty);
      }
      return lastEmpty;
    }
    if (lastError) throw lastError;
    throw new AppError("Nearby places are temporarily unavailable from the configured providers.", 503, "NEARBY_SEARCH_UNAVAILABLE");
  }

  async #reverseGeoapify({ latitude, longitude, precise, signal, deadline }) {
    const url = new URL("/v1/geocode/reverse", this.config.geoapifyBaseUrl ?? "https://api.geoapify.com");
    url.search = new URLSearchParams({
      lat: String(precise ? latitude : Number(latitude.toFixed(3))),
      lon: String(precise ? longitude : Number(longitude.toFixed(3))),
      format: "json",
      limit: "1",
      ...(precise ? { type: "street" } : { type: "city" }),
      apiKey: this.config.geoapifyApiKey
    }).toString();
    return normalizeGeoapifyLocation(await this.#fetchJson("geoapify", url.href, {
      signal, operation: "reverse", deadline
    }), precise);
  }

  async #reverseLocationIq({ latitude, longitude, precise, signal, deadline }) {
    const url = new URL("/v1/reverse", this.config.locationIqBaseUrl ?? "https://us1.locationiq.com");
    url.search = new URLSearchParams({
      key: this.config.locationIqApiKey,
      lat: String(precise ? latitude : Number(latitude.toFixed(3))),
      lon: String(precise ? longitude : Number(longitude.toFixed(3))),
      format: "json",
      addressdetails: "1",
      zoom: precise ? "18" : "14",
      "accept-language": "en"
    }).toString();
    return normalizeLocationIqLocation(await this.#fetchJson("locationiq", url.href, {
      signal, operation: "reverse", deadline
    }), precise);
  }

  async #reverseTomTom({ latitude, longitude, precise, signal, deadline }) {
    const lookupLatitude = precise ? latitude : Number(latitude.toFixed(3));
    const lookupLongitude = precise ? longitude : Number(longitude.toFixed(3));
    const url = new URL(`/search/2/reverseGeocode/${lookupLatitude},${lookupLongitude}.json`, this.config.tomtomBaseUrl ?? "https://api.tomtom.com");
    url.search = new URLSearchParams({
      key: this.config.tomtomApiKey,
      returnSpeedLimit: "false",
      ...(precise ? { radius: "100" } : {})
    }).toString();
    return normalizeTomTomLocation(await this.#fetchJson("tomtom", url.href, {
      signal, operation: "reverse", deadline
    }), precise);
  }

  async reverseGeocode({ latitude, longitude, precise = false, signal }) {
    if (!isCoordinate(latitude, longitude)) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }
    if (typeof precise !== "boolean") {
      throw new AppError("Precise lookup must be enabled or disabled.", 400, "INVALID_LOCATION_PRECISION");
    }
    const cacheKey = JSON.stringify([
      "reverse", cacheCoordinate(precise ? latitude : Number(latitude.toFixed(3))),
      cacheCoordinate(precise ? longitude : Number(longitude.toFixed(3))), precise
    ]);
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;
    const providers = this.#reverseProviders();
    if (!providers.length) {
      throw new AppError("No reverse-geocoding provider is configured. Add a Geoapify, LocationIQ, or TomTom API key.", 503, "REVERSE_GEOCODE_UNCONFIGURED");
    }

    let lastResult;
    const areaResults = [];
    let lastError;
    const deadline = this.now() + this.totalTimeoutMs;
    for (const provider of providers) {
      if (signal?.aborted) throw new AppError("The location lookup was cancelled.", 499, "REQUEST_CANCELLED");
      if (this.#isCoolingDown(provider)) continue;
      try {
        const input = { latitude, longitude, precise, signal, deadline };
        const result = provider === "geoapify"
          ? await this.#reverseGeoapify(input)
          : provider === "locationiq"
            ? await this.#reverseLocationIq(input)
            : await this.#reverseTomTom(input);
        if (!result) continue;
        if (precise && result.precision !== "address") {
          areaResults.push(result);
          if (!lastResult || areaSpecificity(result) > areaSpecificity(lastResult)) {
            lastResult = result;
          }
          continue;
        }
        this.#cacheSet(cacheKey, result);
        return result;
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        lastError = error;
        this.#noteProviderFailure(provider, error);
      }
    }
    if (lastResult) {
      const uniqueResults = [...new Map(areaResults.map((result) => [
        result.label.toLowerCase(),
        result
      ])).values()];
      const value = {
        ...lastResult,
        ...(uniqueResults.length > 1
          ? {
              providerMatches: uniqueResults.map(({ provider, label, attribution, attributionUrl }) => ({
                provider, label, attribution, attributionUrl
              }))
            }
          : {})
      };
      this.#cacheSet(cacheKey, value);
      return value;
    }
    if (lastError) throw lastError;
    throw new AppError("No place name was found for these coordinates.", 404, "REVERSE_GEOCODE_NOT_FOUND");
  }
}

export const nearbyPlaceCategories = Object.freeze(
  Object.fromEntries(Object.entries(CATEGORY_LABELS).map(([id, label]) => [id, label]))
);
export const nearbyPlaceRadii = ALLOWED_RADII;
