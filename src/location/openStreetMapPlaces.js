import { AppError } from "../core/errors/AppError.js";

const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const REQUEST_TIMEOUT_MS = 9_000;
const RESPONSE_MAX_BYTES = 512 * 1024;
const RESPONSE_MAX_RESULTS = 20;
const QUERY_CATEGORIES = Object.freeze({
  pharmacy: { label: "Pharmacy", filters: [{ key: "amenity", values: ["pharmacy"] }] },
  food: { label: "Food", filters: [{ key: "amenity", values: ["restaurant", "cafe", "fast_food"] }] },
  groceries: { label: "Groceries", filters: [{ key: "shop", values: ["supermarket", "convenience"] }] },
  fuel: { label: "Fuel station", filters: [{ key: "amenity", values: ["fuel"] }] },
  healthcare: { label: "Healthcare", filters: [{ key: "amenity", values: ["hospital", "clinic", "doctors"] }] },
  hospitals: { label: "Hospitals", filters: [{ key: "amenity", values: ["hospital"] }] },
  hotels: { label: "Hotels and lodging", filters: [{ key: "tourism", values: ["hotel", "motel", "hostel", "guest_house"] }] },
  banks: { label: "Banks", filters: [{ key: "amenity", values: ["bank"] }] },
  atms: { label: "ATMs", filters: [{ key: "amenity", values: ["atm"] }] },
  shopping: { label: "Shopping centres", filters: [{ key: "shop", values: ["mall", "department_store"] }] },
  parks: { label: "Parks", filters: [{ key: "leisure", values: ["park", "garden"] }] },
  transit: {
    label: "Public transport",
    filters: [
      { key: "railway", values: ["station"] },
      { key: "amenity", values: ["bus_station"] },
      { key: "public_transport", values: ["station"] }
    ]
  },
  post_offices: { label: "Post offices", filters: [{ key: "amenity", values: ["post_office"] }] }
});
const ALLOWED_RADII = new Set([500, 1000, 2000, 5000]);

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function coordinatesForElement(element) {
  const latitude = element?.type === "node" ? element.lat : element?.center?.lat;
  const longitude = element?.type === "node" ? element.lon : element?.center?.lon;
  return isCoordinate(latitude, longitude) ? { latitude, longitude } : null;
}

function distanceMeters(from, to) {
  const radians = (value) => (value * Math.PI) / 180;
  const dLat = radians(to.latitude - from.latitude);
  const dLon = radians(to.longitude - from.longitude);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function buildQuery({ category, latitude, longitude, radiusMeters }) {
  const definition = QUERY_CATEGORIES[category];
  if (!definition || !ALLOWED_RADII.has(radiusMeters) || !isCoordinate(latitude, longitude)) {
    throw new AppError("Choose a supported place category, radius, and valid coordinates.", 400, "INVALID_NEARBY_SEARCH");
  }

  const roundedLatitude = Number(latitude.toFixed(5));
  const roundedLongitude = Number(longitude.toFixed(5));
  const statements = definition.filters.map(({ key, values }) => (
    `nwr(around:${radiusMeters},${roundedLatitude},${roundedLongitude})[${key}~"^(${values.join("|")})$"];`
  ));
  const selection = statements.length === 1
    ? statements[0]
    : `(${statements.join("")});`;
  const query = `[out:json][timeout:7];${selection}out center;`;
  return {
    definition,
    origin: { latitude: roundedLatitude, longitude: roundedLongitude, radiusMeters },
    query
  };
}

async function readBoundedBody(response) {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > RESPONSE_MAX_BYTES) {
    throw new AppError("OpenStreetMap returned an oversized nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > RESPONSE_MAX_BYTES) {
      throw new AppError("OpenStreetMap returned an oversized nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > RESPONSE_MAX_BYTES) {
        await reader.cancel();
        throw new AppError("OpenStreetMap returned an oversized nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function normalizeResults(elements, category, origin) {
  const results = [];
  const seen = new Set();
  for (const element of elements) {
    if (
      !["node", "way", "relation"].includes(element?.type)
      || !Number.isSafeInteger(element.id) || element.id < 1
      || typeof element.tags?.name !== "string" || !element.tags.name.trim()
    ) continue;

    const coordinates = coordinatesForElement(element);
    if (!coordinates) continue;
    const distance = distanceMeters(origin, coordinates);
    if (distance > origin.radiusMeters) continue;
    const key = `${element.type}/${element.id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const googleMapsUrl = new URL("https://www.google.com/maps/dir/");
    googleMapsUrl.search = new URLSearchParams({
      api: "1",
      destination: `${coordinates.latitude},${coordinates.longitude}`
    }).toString();

    const tags = element.tags;
    const street = safeTag(tags["addr:street"]);
    const houseNumber = safeTag(tags["addr:housenumber"]);
    const address = [
      [houseNumber, street].filter(Boolean).join(" "),
      safeTag(tags["addr:suburb"] ?? tags["addr:city"]),
      safeTag(tags["addr:postcode"])
    ].filter(Boolean).join(", ");
    const website = safeHttpsUrl(tags.website ?? tags["contact:website"]);
    const result = {
      name: element.tags.name.trim().slice(0, 120),
      category,
      distanceMeters: distance,
      coordinates,
      openStreetMapUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
      directionsUrl: googleMapsUrl.href
    };
    const phone = safeTag(tags.phone ?? tags["contact:phone"]);
    const openingHours = safeTag(tags.opening_hours);
    if (address) result.address = address;
    if (phone) result.phone = phone;
    if (website) result.website = website;
    if (openingHours) result.openingHours = openingHours;
    results.push(result);
  }

  function safeTag(value) {
    return typeof value === "string" && value.trim()
      ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 160)
      : null;
  }

  function safeHttpsUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  return results.sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, RESPONSE_MAX_RESULTS);
}

export class OpenStreetMapPlacesService {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async searchNearby({ latitude, longitude, category, radiusMeters = 2000 }) {
    const { definition, origin, query } = buildQuery({ latitude, longitude, category, radiusMeters });
    let lastError;

    for (const endpoint of ENDPOINTS) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "User-Agent": "DreamLineAI/1.0 (nearby places lookup)"
          },
          body: new URLSearchParams({ data: query }),
          signal: controller.signal,
          redirect: "error"
        });

        if (!response.ok) {
          if (response.status === 429) {
            throw new AppError("OpenStreetMap is rate-limiting nearby searches. Please try again later.", 429, "NEARBY_SEARCH_RATE_LIMITED");
          }
          throw new AppError("OpenStreetMap could not complete the nearby search.", 502, "NEARBY_SEARCH_PROVIDER_FAILED");
        }

        const text = await readBoundedBody(response);
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new AppError("OpenStreetMap returned an invalid nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
        }
        if (!Array.isArray(payload?.elements) || (typeof payload.remark === "string" && payload.remark.trim())) {
          throw new AppError("OpenStreetMap returned an invalid nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
        }

        return {
          provider: "openstreetmap",
          category: definition.label,
          radiusMeters,
          retrievedAt: new Date().toISOString(),
          results: normalizeResults(payload.elements, definition.label, origin),
          attribution: "© OpenStreetMap contributors",
          attributionUrl: "https://www.openstreetmap.org/copyright"
        };
      } catch (error) {
        if (error?.code === "NEARBY_SEARCH_RATE_LIMITED") throw error;
        lastError = controller.signal.aborted
          ? new AppError("The nearby places search timed out. Please try again.", 504, "NEARBY_SEARCH_TIMEOUT")
          : error?.isOperational
            ? error
            : new AppError("OpenStreetMap could not be reached. Please try again.", 502, "NEARBY_SEARCH_PROVIDER_FAILED");
      } finally {
        clearTimeout(timeout);
      }
    }

    throw lastError ?? new AppError("OpenStreetMap could not be reached. Please try again.", 502, "NEARBY_SEARCH_PROVIDER_FAILED");
  }
}

export const nearbyPlaceCategories = Object.freeze(
  Object.fromEntries(Object.entries(QUERY_CATEGORIES).map(([id, value]) => [id, value.label]))
);
export const nearbyPlaceRadii = Object.freeze([...ALLOWED_RADII]);
