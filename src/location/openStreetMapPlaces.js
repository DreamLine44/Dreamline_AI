import { AppError } from "../core/errors/AppError.js";

const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter"
];
const PHOTON_ENDPOINT = "https://photon.komoot.io/api/";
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
  post_offices: { label: "Post offices", filters: [{ key: "amenity", values: ["post_office"] }] },
  places: {
    label: "Nearby places",
    filters: [
      { key: "amenity", values: ["pharmacy", "restaurant", "cafe", "fast_food", "fuel", "hospital", "clinic", "doctors", "hotel", "motel", "hostel", "guest_house", "bank", "atm", "bus_station", "post_office"] },
      { key: "shop", values: ["supermarket", "convenience", "mall", "department_store"] },
      { key: "tourism", values: ["hotel", "motel", "hostel", "guest_house"] },
      { key: "leisure", values: ["park", "garden"] },
      { key: "railway", values: ["station"] },
      { key: "public_transport", values: ["station"] }
    ]
  }
});
const ALLOWED_RADII = new Set([500, 1000, 2000, 5000]);
const GENERIC_PHOTON_SEARCHES = [
  { query: "restaurant", filters: [{ key: "amenity", values: ["restaurant", "cafe", "fast_food"] }] },
  { query: "shop", filters: [{ key: "shop", values: ["supermarket", "convenience", "mall", "department_store"] }] },
  { query: "fuel", filters: [{ key: "amenity", values: ["fuel"] }] },
  { query: "pharmacy", filters: [{ key: "amenity", values: ["pharmacy"] }] },
  { query: "hospital", filters: [{ key: "amenity", values: ["hospital", "clinic", "doctors"] }] },
  { query: "hotel", filters: [{ key: "tourism", values: ["hotel", "motel", "hostel", "guest_house"] }] },
  { query: "park", filters: [{ key: "leisure", values: ["park", "garden"] }] },
  { query: "bank", filters: [{ key: "amenity", values: ["bank", "atm"] }] },
  { query: "bus station", filters: [{ key: "amenity", values: ["bus_station"] }, { key: "railway", values: ["station"] }] }
];

function isCoordinate(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
    && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

function coordinatesForElement(element) {
  const latitude = element?.type === "node" ? element.lat : element?.center?.lat;
  const longitude = element?.type === "node" ? element.lon : element?.center?.lon;
  return isCoordinate(latitude, longitude) ? { latitude, longitude } : null;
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

function photonBoundingBoxes(origin) {
  const radians = Math.PI / 180;
  const angularRadius = origin.radiusMeters / 6_371_000;
  const latitudeDelta = angularRadius / radians;
  const latitudeRadians = origin.latitude * radians;
  const cosineLatitude = Math.abs(Math.cos(latitudeRadians));
  const longitudeDelta = cosineLatitude <= Math.sin(angularRadius)
    ? 180
    : Math.asin(Math.sin(angularRadius) / cosineLatitude) / radians;
  const south = Math.max(-90, origin.latitude - latitudeDelta);
  const north = Math.min(90, origin.latitude + latitudeDelta);

  if (longitudeDelta >= 180) return [[-180, south, 180, north]];

  const west = origin.longitude - longitudeDelta;
  const east = origin.longitude + longitudeDelta;
  if (west < -180) {
    return [
      [west + 360, south, 180, north],
      [-180, south, east, north]
    ];
  }
  if (east > 180) {
    return [
      [west, south, 180, north],
      [-180, south, east - 360, north]
    ];
  }
  return [[west, south, east, north]];
}

function photonFeaturesToElements(features, definition) {
  const allowedTags = new Set(
    definition.filters.flatMap(({ key, values }) => values.map((value) => `${key}:${value}`))
  );
  const elements = [];

  for (const feature of features) {
    const properties = feature?.properties;
    const coordinates = feature?.geometry?.coordinates;
    const longitude = coordinates?.[0];
    const latitude = coordinates?.[1];
    const type = { N: "node", W: "way", R: "relation" }[properties?.osm_type];
    const hasName = typeof properties?.name === "string" && Boolean(properties.name.trim());
    const isFuelStation = definition.label === "Fuel station"
      && allowedTags.has(`${properties?.osm_key}:${properties?.osm_value}`);
    if (
      !type
      || !Number.isSafeInteger(properties.osm_id) || properties.osm_id < 1
      || (!hasName && !isFuelStation)
      || !isCoordinate(latitude, longitude)
      || !allowedTags.has(`${properties.osm_key}:${properties.osm_value}`)
    ) continue;

    const tags = {
      name: hasName ? properties.name : "Unnamed fuel station",
      "addr:street": properties.street,
      "addr:housenumber": properties.housenumber,
      "addr:suburb": properties.district ?? properties.locality,
      "addr:city": properties.city,
      "addr:postcode": properties.postcode,
      phone: properties.phone,
      website: properties.website,
      opening_hours: properties.opening_hours
    };
    if (allowedTags.has(`${properties.osm_key}:${properties.osm_value}`)) {
      tags[properties.osm_key] = properties.osm_value;
    }
    elements.push(type === "node"
      ? { type, id: properties.osm_id, lat: latitude, lon: longitude, tags }
      : { type, id: properties.osm_id, center: { lat: latitude, lon: longitude }, tags });
  }

  return elements;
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
    const hasName = typeof element?.tags?.name === "string" && Boolean(element.tags.name.trim());
    const isFuelStation = category === "Fuel station" && element?.tags?.amenity === "fuel";
    if (
      !["node", "way", "relation"].includes(element?.type)
      || !Number.isSafeInteger(element.id) || element.id < 1
      || (!hasName && !isFuelStation)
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
    const name = safeTag(tags.name) ?? (isFuelStation ? "Unnamed fuel station" : null);
    if (!name) continue;
    const resultCategory = category === "Nearby places"
      ? categoryForTags(tags)
      : category;
    const street = safeTag(tags["addr:street"]);
    const houseNumber = safeTag(tags["addr:housenumber"]);
    const address = [
      [houseNumber, street].filter(Boolean).join(" "),
      safeTag(tags["addr:suburb"] ?? tags["addr:city"]),
      safeTag(tags["addr:postcode"])
    ].filter(Boolean).join(", ");
    const website = safeHttpsUrl(tags.website ?? tags["contact:website"]);
    const result = {
      name: name.slice(0, 120),
      category: resultCategory,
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

  return results.sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, RESPONSE_MAX_RESULTS);
}

function categoryForTags(tags) {
  const amenity = tags.amenity;
  const shop = tags.shop;
  if (amenity === "pharmacy") return "Pharmacy";
  if (["restaurant", "cafe", "fast_food"].includes(amenity)) return "Food";
  if (amenity === "fuel") return "Fuel station";
  if (["hospital", "clinic", "doctors"].includes(amenity)) return "Healthcare";
  if (["hotel", "motel", "hostel", "guest_house"].includes(amenity) ||
      ["hotel", "motel", "hostel", "guest_house"].includes(tags.tourism)) return "Hotels and lodging";
  if (amenity === "bank") return "Banks";
  if (amenity === "atm") return "ATMs";
  if (amenity === "bus_station" || tags.railway === "station" || tags.public_transport === "station") return "Public transport";
  if (amenity === "post_office") return "Post offices";
  if (["supermarket", "convenience"].includes(shop)) return "Groceries";
  if (["mall", "department_store"].includes(shop)) return "Shopping centres";
  if (["park", "garden"].includes(tags.leisure)) return "Parks";
  return "Nearby place";
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]);
    }
  });
  const settledWorkers = await Promise.allSettled(workers);
  const failure = settledWorkers.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return results;
}

export class OpenStreetMapPlacesService {
  provider = "openstreetmap";

  constructor({ fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async searchPhotonNearby({ definition, origin, signal }) {
    const features = [];
    for (const bbox of photonBoundingBoxes(origin)) {
      const searches = definition.label === "Nearby places"
        ? GENERIC_PHOTON_SEARCHES
        : [{
          query: definition.filters[0].values[0].replaceAll("_", " "),
          filters: definition.filters
        }];
      const requestSearch = async (search) => {
        const url = new URL(PHOTON_ENDPOINT);
        url.searchParams.set("q", search.query);
        url.searchParams.set("limit", "100");
        url.searchParams.set("bbox", bbox.join(","));
        for (const { key, values } of search.filters) {
          for (const value of values) url.searchParams.append("osm_tag", `${key}:${value}`);
        }

        const controller = new AbortController();
        const abort = () => controller.abort();
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const response = await this.fetchImpl(url, {
            headers: {
              Accept: "application/geo+json, application/json",
              "User-Agent": "DreamLineAI/1.0 (nearby places lookup)"
            },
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
          if (!Array.isArray(payload?.features)) {
            throw new AppError("OpenStreetMap returned an invalid nearby search response.", 502, "NEARBY_SEARCH_INVALID_RESPONSE");
          }
          return payload.features;
        } catch (error) {
          if (signal?.aborted) {
            throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
          }
          if (error?.isOperational) throw error;
          if (controller.signal.aborted) {
            throw new AppError("The nearby places search timed out. Please try again.", 504, "NEARBY_SEARCH_TIMEOUT");
          }
          throw new AppError("OpenStreetMap could not be reached. Please try again.", 502, "NEARBY_SEARCH_PROVIDER_FAILED");
        } finally {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", abort);
        }
      };
      const results = await mapWithConcurrency(searches, 3, requestSearch);
      features.push(...results.flat());
    }

    return {
      provider: "openstreetmap",
      category: definition.label,
      radiusMeters: origin.radiusMeters,
      retrievedAt: new Date().toISOString(),
      results: normalizeResults(photonFeaturesToElements(features, definition), definition.label, origin),
      attribution: "© OpenStreetMap contributors",
      attributionUrl: "https://www.openstreetmap.org/copyright"
    };
  }

  async searchNearby({ latitude, longitude, category, radiusMeters = 2000, signal }) {
    const { definition, origin, query } = buildQuery({ latitude, longitude, category, radiusMeters });

    for (const endpoint of ENDPOINTS) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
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

        const results = normalizeResults(payload.elements, definition.label, origin);
        if (results.length === 0) continue;

        return {
          provider: "openstreetmap",
          category: definition.label,
          radiusMeters,
          retrievedAt: new Date().toISOString(),
          results,
          attribution: "© OpenStreetMap contributors",
          attributionUrl: "https://www.openstreetmap.org/copyright"
        };
      } catch (error) {
        if (signal?.aborted || error?.code === "REQUEST_CANCELLED") {
          throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
        }
        if (error?.code === "NEARBY_SEARCH_RATE_LIMITED") throw error;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      }
    }

    if (signal?.aborted) throw new AppError("The nearby places search was cancelled.", 499, "REQUEST_CANCELLED");
    return this.searchPhotonNearby({ definition, origin, signal });
  }
}

export const nearbyPlaceCategories = Object.freeze(
  Object.fromEntries(Object.entries(QUERY_CATEGORIES).map(([id, value]) => [id, value.label]))
);
export const nearbyPlaceRadii = Object.freeze([...ALLOWED_RADII]);
