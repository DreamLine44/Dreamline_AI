import { AppError } from "../core/errors/AppError.js";
import { fetchProviderJson } from "../research/providerHttp.js";
import { GooglePlacesNearbyService } from "./googlePlacesNearby.js";
import { encodePlusCode } from "./plusCode.js";

const MAX_RESULTS = 20;
const MAX_PROVIDER_RESULTS = 50;
const MAX_CLOSE_RESULTS = 14;
const MAX_EXTENDED_RESULTS = MAX_RESULTS - MAX_CLOSE_RESULTS;
const CLOSE_PLACES_RADIUS_METERS = 1000;
const PROVIDER_COOLDOWN_MS = 5 * 60_000;
const REVERSE_PROVIDER_PRIORITY = Object.freeze({
  locationiq: 0,
  geoapify: 1,
  openstreetmap: 2,
  tomtom: 3
});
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

function directionsUrl(latitude, longitude) {
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("destination", `${latitude},${longitude}`);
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
  return merged.sort((first, second) => first.distanceMeters - second.distanceMeters);
}

function prioritizeNearbyResults(results, radiusMeters) {
  const sorted = [...results].sort((first, second) => first.distanceMeters - second.distanceMeters);
  if (radiusMeters <= CLOSE_PLACES_RADIUS_METERS || sorted.length <= MAX_RESULTS) {
    return sorted.slice(0, MAX_RESULTS);
  }

  const close = sorted.filter((place) => place.distanceMeters <= CLOSE_PLACES_RADIUS_METERS);
  const farther = sorted.filter((place) => place.distanceMeters > CLOSE_PLACES_RADIUS_METERS);
  const selectedFarther = farther.slice(0, MAX_EXTENDED_RESULTS);
  const closeLimit = Math.min(close.length, MAX_RESULTS - selectedFarther.length);
  return [...close.slice(0, closeLimit), ...selectedFarther]
    .sort((first, second) => first.distanceMeters - second.distanceMeters);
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
      directionsUrl: directionsUrl(latitude, longitude),
      ...(cleanText(properties.formatted, 240) ? { address: cleanText(properties.formatted, 240) } : {}),
      ...(cleanText(properties.datasource?.raw?.website ?? properties.website, 500)?.startsWith("https://")
        ? { website: cleanText(properties.datasource?.raw?.website ?? properties.website, 500) }
        : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_PROVIDER_RESULTS);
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
      directionsUrl: directionsUrl(latitude, longitude),
      ...(address ? { address } : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_PROVIDER_RESULTS);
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
      directionsUrl: directionsUrl(latitude, longitude),
      ...(address ? { address } : {})
    }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, MAX_PROVIDER_RESULTS);
}

function locationFromParts(parts, { provider, precise, countryCode = null, latitude, longitude }) {
  const locality = cleanText(parts.locality);
  const administrativeArea = cleanText(parts.administrativeArea);
  const region = cleanText(parts.region);
  const country = cleanText(parts.country);
  const road = precise ? cleanText(parts.road) : null;
  const houseNumber = precise ? cleanText(parts.houseNumber) : null;
  const street = road
    ? [houseNumber, road].filter(Boolean).join(" ")
    : null;
  const neighbourhood = cleanText(parts.neighbourhood);
  const label = [...new Set([street, neighbourhood, locality, administrativeArea, region, country].filter(Boolean))].join(", ");
  if (!label) return null;
  const plusCode = encodePlusCode(latitude, longitude);
  return {
    label,
    precision: street ? "address" : "area",
    provider,
    ...(plusCode ? { plusCode } : {}),
    ...(locality ? { locality } : {}),
    ...(administrativeArea ? { administrativeArea } : {}),
    ...(street ? { street } : {}),
    ...(houseNumber ? { houseNumber } : {}),
    ...(neighbourhood ? { neighbourhood } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    attribution: provider === "geoapify"
      ? "Powered by Geoapify"
      : provider === "tomtom"
        ? "TomTom"
        : "Search by LocationIQ.com",
    attributionUrl: provider === "geoapify"
      ? "https://www.geoapify.com/"
      : provider === "tomtom"
        ? "https://www.tomtom.com/"
        : "https://locationiq.com/"
  };
}

function locationSpecificity(result) {
  return Number(Boolean(result.street)) * 16
    + Number(Boolean(result.houseNumber)) * 4
    + Number(Boolean(result.neighbourhood)) * 8
    + Number(Boolean(result.locality)) * 4
    + Number(Boolean(result.administrativeArea)) * 2
    + Number(Boolean(result.region))
    + Number(Boolean(result.country));
}

function normalizedLocationPart(value) {
  return typeof value === "string"
    ? value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "")
    : "";
}

function comparableLocationPart(result, key) {
  const value = normalizedLocationPart(result[key]);
  const houseNumber = normalizedLocationPart(result.houseNumber);
  return key === "street" && houseNumber && value.startsWith(houseNumber)
    ? value.slice(houseNumber.length)
    : value;
}

function locationsCompatible(first, second) {
  if (first === second) return true;
  let sharedParts = 0;
  for (const key of [
    "locality",
    "neighbourhood",
    "administrativeArea",
    "street",
    "houseNumber",
    "region",
    "countryCode",
    "country"
  ]) {
    const firstPart = comparableLocationPart(first, key);
    const secondPart = comparableLocationPart(second, key);
    if (!firstPart || !secondPart) continue;
    sharedParts++;
    if (firstPart !== secondPart) return false;
  }
  return sharedParts > 0;
}

function selectConsensusLocation(locationResults) {
  const trustedResults = locationResults.filter((result) => result.provider !== "tomtom");
  if (!trustedResults.length) {
    return {
      result: locationResults.reduce((best, result) =>
        locationSpecificity(result) > locationSpecificity(best) ? result : best
      ),
      matches: locationResults,
      ignoredProviders: []
    };
  }

  const ranked = trustedResults.map((candidate, index) => ({
    candidate,
    index,
    agreements: trustedResults.filter((other) => locationsCompatible(candidate, other)).length
  })).sort((first, second) =>
    second.agreements - first.agreements
    || locationSpecificity(second.candidate) - locationSpecificity(first.candidate)
    || first.index - second.index
  );
  const selected = ranked[0].candidate;
  const matches = trustedResults.filter((result) => locationsCompatible(selected, result));
  const ignoredProviders = locationResults
  .filter((result) => !matches.includes(result) && !locationsCompatible(selected, result))
    .map(({ provider }) => provider);
  return {
    result: selected,
    matches: locationResults,
    ignoredProviders
  };
}

function withProviderMatches(result, locationResults, ignoredProviders = []) {
  if (locationResults.length < 2 && !ignoredProviders.length) return result;
  const orderedResults = [...locationResults].sort((first, second) =>
    (REVERSE_PROVIDER_PRIORITY[first.provider] ?? Number.MAX_SAFE_INTEGER)
      - (REVERSE_PROVIDER_PRIORITY[second.provider] ?? Number.MAX_SAFE_INTEGER)
  );
  return {
    ...result,
    providerMatches: orderedResults.map(({ provider, label, attribution, attributionUrl }) => ({
      provider,
      label,
      attribution,
      attributionUrl
    })),
    ...(ignoredProviders.length ? { ignoredProviders: [...new Set(ignoredProviders)] } : {})
  };
}

function normalizeGeoapifyLocation(payload, precise, latitude, longitude) {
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
  }, { provider: "geoapify", precise, countryCode: item.country_code?.toUpperCase?.() ?? null, latitude, longitude });
}

function normalizeLocationIqLocation(payload, precise, latitude, longitude) {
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
  }, { provider: "locationiq", precise, countryCode: address.country_code?.toUpperCase?.() ?? null, latitude, longitude });
}

function normalizeTomTomLocation(payload, precise, latitude, longitude) {
  const address = payload?.addresses?.[0]?.address;
  if (!address || typeof address !== "object") return null;
  return locationFromParts({
    locality: address.municipalitySubdivision || address.localName || address.municipality,
    administrativeArea: address.countrySecondarySubdivision ?? address.countrySubdivisionName,
    region: address.countrySubdivisionName ?? address.countrySubdivision,
    country: address.country,
    road: address.streetName,
    houseNumber: address.streetNumber,
    neighbourhood: address.municipalitySubdivision || address.localName
  }, { provider: "tomtom", precise, countryCode: address.countryCode, latitude, longitude });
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
    googlePlaces,
    nominatim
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
    this.nominatim = nominatim ?? null;
    this.googlePlaces = googlePlaces ?? new GooglePlacesNearbyService({
      apiKey: config.googlePlacesEnabled ? config.googlePlacesApiKey : ""
    });
    this.cache = new Map();
    this.cooldowns = new Map();
  }

  #nearbyProviders(category) {
    return [
      ...(this.config.googlePlacesEnabled && this.googlePlaces.configured ? ["google_places"] : []),
      ...(this.config.geoapifyApiKey ? ["geoapify"] : []),
      ...(this.config.locationIqApiKey && this.config.locationIqNearbyEnabled && category !== "places" ? ["locationiq"] : []),
      ...(this.config.tomtomApiKey ? ["tomtom"] : [])
    ];
  }

  #reverseProviders() {
    return [
      ...(this.config.locationIqApiKey ? ["locationiq"] : []),
      ...(this.config.geoapifyApiKey ? ["geoapify"] : []),
      ...(this.config.tomtomApiKey ? ["tomtom"] : [])
    ];
  }

  #reverseWithProvider(provider, input) {
    if (provider === "geoapify") return this.#reverseGeoapify(input);
    if (provider === "locationiq") return this.#reverseLocationIq(input);
    return this.#reverseTomTom(input);
  }

  get provider() {
    return this.#eligibleNearbyProviders("fuel")[0] ?? null;
  }

  get fallbackProvider() {
    return this.#eligibleNearbyProviders("fuel")[1] ?? null;
  }

  #eligibleNearbyProviders(category) {
    return this.#nearbyProviders(category).filter((provider) =>
      provider !== "tomtom" || this.defaultRadiusMeters > CLOSE_PLACES_RADIUS_METERS
    );
  }

  get reverseProvider() {
    return this.#reverseProviders()[0] ?? (this.nominatim ? "openstreetmap" : null);
  }

  get providerStatuses() {
    const ids = ["geoapify", "locationiq", "tomtom", "google_places"];
    if (this.config.googlePlacesEnabled && this.googlePlaces.configured) {
      ids.unshift(ids.pop());
    }
    return ids.map((id) => ({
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
    return [
      ...["locationiq", "geoapify", "tomtom"].map((id) => ({
        id,
        configured: id === "locationiq"
          ? Boolean(this.config.locationIqApiKey)
          : id === "geoapify"
            ? Boolean(this.config.geoapifyApiKey)
            : Boolean(this.config.tomtomApiKey)
      })),
      { id: "openstreetmap", configured: Boolean(this.nominatim) }
    ];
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
    url.searchParams.set("limit", String(MAX_PROVIDER_RESULTS));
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
      limit: String(MAX_PROVIDER_RESULTS),
      language: "en-US"
    }).toString();
    const payload = await this.#fetchJson("tomtom", url.href, { signal, operation: "nearby", deadline });
    return normalizeTomTomPlaces(payload, category, { latitude, longitude }, radiusMeters);
  }

  async #searchGooglePlaces(input) {
    await this.quotaStore?.consume({ provider: "google_places", operation: "nearby" });
    return this.googlePlaces.searchNearby(input);
  }

  async #searchNearbyByName({ latitude, longitude, query, radiusMeters, signal }) {
    if (
      typeof query !== "string" ||
      query.length > 100 ||
      query.trim().length < 2 ||
      query.trim().length > 100 ||
      /[\u0000-\u001f\u007f]/.test(query) ||
      !isCoordinate(latitude, longitude) ||
      !Number.isInteger(radiusMeters) || !ALLOWED_RADII.includes(radiusMeters)
    ) {
      throw new AppError("Enter a place name between 2 and 100 characters and choose a valid location and radius.", 400, "INVALID_NEARBY_SEARCH");
    }
    if (typeof this.nominatim?.searchNearby !== "function") {
      throw new AppError("Free place-name search is unavailable because OpenStreetMap search is disabled.", 503, "NEARBY_SEARCH_UNAVAILABLE");
    }
    if (signal?.aborted) {
      throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
    }

    const normalizedQuery = query.trim().replace(/\s+/g, " ");
    const cacheKey = JSON.stringify([
      "nearby-name",
      normalizedQuery.toLocaleLowerCase(),
      Number(latitude.toFixed(5)),
      Number(longitude.toFixed(5)),
      radiusMeters
    ]);
    const cached = this.#cacheGet(cacheKey);
    if (cached) return cached;

    const deadline = this.now() + this.totalTimeoutMs;
    await this.quotaStore?.consume({ provider: "openstreetmap", operation: "nearby" });
    const remainingMs = deadline - this.now();
    if (remainingMs <= 0) {
      throw new AppError("Location providers exceeded the total lookup time budget.", 504, "LOCATION_LOOKUP_TIMEOUT");
    }
    const result = await this.nominatim.searchNearby({
      latitude,
      longitude,
      query: normalizedQuery,
      radiusMeters,
      signal,
      timeoutMs: Math.min(this.timeoutMs, remainingMs)
    });
    this.#cacheSet(cacheKey, result);
    return result;
  }

  async searchNearby({ latitude, longitude, category, query, radiusMeters = this.defaultRadiusMeters, signal }) {
    if (query !== undefined && typeof query !== "string") {
      throw new AppError("Place-name queries must be text.", 400, "INVALID_NEARBY_SEARCH");
    }
    if (typeof query === "string" && query.trim()) {
      return this.#searchNearbyByName({ latitude, longitude, query, radiusMeters, signal });
    }
    if (
      !Object.hasOwn(PLACE_CATEGORIES, category) ||
      !isCoordinate(latitude, longitude) ||
      !Number.isInteger(radiusMeters) || !ALLOWED_RADII.includes(radiusMeters)
    ) {
      throw new AppError("Choose a supported place category, radius, and valid coordinates.", 400, "INVALID_NEARBY_SEARCH");
    }
    const origin = { latitude, longitude };
    const providers = this.#nearbyProviders(category)
      .filter((provider) => provider !== "tomtom" || radiusMeters > CLOSE_PLACES_RADIUS_METERS);
    if (!providers.length) {
      throw new AppError(
        "No eligible provider is configured for this radius. Configure Geoapify, enable Google Places, or choose a radius beyond 1 km for TomTom results.",
        503,
        "NEARBY_SEARCH_UNCONFIGURED"
      );
    }

    let lastEmpty;
    let lastError;
    const deadline = this.now() + this.totalTimeoutMs;
    const providerResults = [];
    const attemptedProviders = [];
    const unavailableProviders = [];
    const outcomes = await Promise.all(providers.map(async (provider) => {
      if (signal?.aborted) {
        throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
      }
      if (this.#isCoolingDown(provider)) return { provider, skipped: true };
      try {
        if (provider === "google_places") {
          const googleRadius = Math.min(radiusMeters, CLOSE_PLACES_RADIUS_METERS);
          const result = await this.#searchGooglePlaces({
            latitude, longitude, category, radiusMeters: googleRadius, signal
          });
          return { provider, results: result.results };
        }
        const results = provider === "geoapify"
          ? await this.#searchGeoapify({ category, latitude, longitude, radiusMeters, signal, deadline })
          : provider === "locationiq"
            ? await this.#searchLocationIq({ category, latitude, longitude, radiusMeters, signal, deadline })
            : await this.#searchTomTom({ category, latitude, longitude, radiusMeters, signal, deadline });
        return {
          provider,
          results: provider === "tomtom"
            ? results.filter((place) => place.distanceMeters > CLOSE_PLACES_RADIUS_METERS)
            : results
        };
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        this.#noteProviderFailure(provider, error);
        return { provider, error };
      }
    }));

    for (const outcome of outcomes) {
      if (outcome.skipped) {
        unavailableProviders.push(outcome.provider);
        continue;
      }
      attemptedProviders.push(outcome.provider);
      if (outcome.error) {
        lastError = outcome.error;
        unavailableProviders.push(outcome.provider);
        continue;
      }
      if (outcome.results.length) {
        providerResults.push({ provider: outcome.provider, results: outcome.results });
      } else {
        lastEmpty = { provider: outcome.provider, results: [] };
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
        results: prioritizeNearbyResults(mergedResults, radiusMeters),
        ...(unavailableProviders.length ? { unavailableProviders } : {}),
        attribution: metadata.map(({ attribution }) => attribution).join(" · "),
        attributionUrl: primary.attributionUrl
      };
      return value;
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
        ...(unavailableProviders.length ? { unavailableProviders } : {}),
        providers: metadata,
        attribution: metadata.length
          ? metadata.map(({ attribution }) => attribution).join(" · ")
          : lastEmpty.attribution,
        attributionUrl: metadata[0]?.attributionUrl ?? PROVIDER_ATTRIBUTION[lastEmpty.provider].url
      };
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
      ...(precise ? { type: "street" } : {}),
      apiKey: this.config.geoapifyApiKey
    }).toString();
    return normalizeGeoapifyLocation(await this.#fetchJson("geoapify", url.href, {
      signal, operation: "reverse", deadline
    }), precise, latitude, longitude);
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
    }), precise, latitude, longitude);
  }

  async #reverseTomTom({ latitude, longitude, precise, signal, deadline }) {
    const lookupLatitude = precise ? latitude : Number(latitude.toFixed(3));
    const lookupLongitude = precise ? longitude : Number(longitude.toFixed(3));
    const url = new URL(
      `/search/2/reverseGeocode/${lookupLatitude},${lookupLongitude}.json`,
      this.config.tomtomBaseUrl ?? "https://api.tomtom.com"
    );
    url.search = new URLSearchParams({
      key: this.config.tomtomApiKey,
      returnSpeedLimit: "false",
      ...(precise ? { radius: "100" } : {})
    }).toString();
    return normalizeTomTomLocation(await this.#fetchJson("tomtom", url.href, {
      signal, operation: "reverse", deadline
    }), precise, latitude, longitude);
  }

  async reverseGeocode({ latitude, longitude, precise = false, forceRefresh = false, signal }) {
    if (!isCoordinate(latitude, longitude)) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }
    if (typeof precise !== "boolean") {
      throw new AppError("Precise lookup must be enabled or disabled.", 400, "INVALID_LOCATION_PRECISION");
    }
    if (typeof forceRefresh !== "boolean") {
      throw new AppError("Force refresh must be enabled or disabled.", 400, "INVALID_LOCATION_REFRESH");
    }
    const cacheKey = JSON.stringify([
      "reverse", cacheCoordinate(precise ? latitude : Number(latitude.toFixed(3))),
      cacheCoordinate(precise ? longitude : Number(longitude.toFixed(3))), precise
    ]);
    const cached = forceRefresh ? null : this.#cacheGet(cacheKey);
    if (cached) {
      const plusCode = encodePlusCode(latitude, longitude);
      return plusCode ? { ...cached, plusCode } : cached;
    }
    const providers = this.#reverseProviders();
    if (!providers.length && !this.nominatim) {
      throw new AppError("No reverse-geocoding provider is configured. Enable OpenStreetMap fallback or configure a provider API key.", 503, "REVERSE_GEOCODE_UNCONFIGURED");
    }

    const locationResults = [];
    let lastError;
    const deadline = this.now() + this.totalTimeoutMs;
    if (precise) {
      const activeProviders = providers.filter((provider) => !this.#isCoolingDown(provider));
      const outcomes = await Promise.allSettled(activeProviders.map((provider) => {
        if (signal?.aborted) {
          throw new AppError("The location lookup was cancelled.", 499, "REQUEST_CANCELLED");
        }
        return this.#reverseWithProvider(provider, { latitude, longitude, precise, signal, deadline });
      }));
      if (signal?.aborted) throw new AppError("The location lookup was cancelled.", 499, "REQUEST_CANCELLED");
      for (let index = 0; index < outcomes.length; index++) {
        const outcome = outcomes[index];
        const provider = activeProviders[index];
        if (outcome.status === "fulfilled") {
          if (outcome.value) locationResults.push(outcome.value);
          continue;
        }
        const error = outcome.reason;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        lastError = error;
        this.#noteProviderFailure(provider, error);
      }
    } else {
      for (const provider of providers) {
        if (signal?.aborted) throw new AppError("The location lookup was cancelled.", 499, "REQUEST_CANCELLED");
        if (this.#isCoolingDown(provider)) continue;
        try {
          const result = await this.#reverseWithProvider(provider, { latitude, longitude, precise, signal, deadline });
          if (!result) continue;
          this.#cacheSet(cacheKey, result);
          return result;
        } catch (error) {
          if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
          if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
          lastError = error;
          this.#noteProviderFailure(provider, error);
        }
      }
    }
    if (this.nominatim && !signal?.aborted) {
      try {
        await this.quotaStore?.consume({ provider: "openstreetmap", operation: "reverse" });
        const remainingMs = deadline - this.now();
        if (remainingMs <= 0) {
          throw new AppError("Location providers exceeded the total lookup time budget.", 504, "LOCATION_LOOKUP_TIMEOUT");
        }
        const osmResult = await this.nominatim.reverseGeocode({
          latitude,
          longitude,
          precise,
          signal,
          timeoutMs: Math.min(this.timeoutMs, remainingMs)
        });
        if (osmResult && !precise) {
          this.#cacheSet(cacheKey, osmResult);
          return osmResult;
        }
        if (osmResult) locationResults.push(osmResult);
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") throw error;
        if (error?.code === "LOCATION_QUOTA_STORE_UNAVAILABLE") throw error;
        if (error?.code === "LOCATION_QUOTA_POLICY_UNAVAILABLE") throw error;
        this.logger.warn("OpenStreetMap reverse-geocoding fallback failed", {
          provider: "openstreetmap",
          errorCode: error?.code ?? "REVERSE_GEOCODE_PROVIDER_FAILED"
        });
        lastError = error;
      }
    }
    if (locationResults.length) {
      const consensus = selectConsensusLocation(locationResults);
      const result = withProviderMatches(
        consensus.result,
        consensus.matches,
        consensus.ignoredProviders
      );
      this.#cacheSet(cacheKey, result);
      return result;
    }
    if (lastError) throw lastError;
    throw new AppError("No place name was found for these coordinates.", 404, "REVERSE_GEOCODE_NOT_FOUND");
  }
}

export const nearbyPlaceCategories = Object.freeze(
  Object.fromEntries(Object.entries(CATEGORY_LABELS).map(([id, label]) => [id, label]))
);
export const nearbyPlaceRadii = ALLOWED_RADII;
