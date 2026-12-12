function distanceMeters(first, second) {
  const radians = (value) => value * Math.PI / 180;
  const deltaLatitude = radians(second.latitude - first.latitude);
  const deltaLongitude = radians(second.longitude - first.longitude);
  const latitude = radians(first.latitude);
  const nextLatitude = radians(second.latitude);
  const haversine = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(latitude) * Math.cos(nextLatitude) * Math.sin(deltaLongitude / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

export class NearbyResearchCache {
  constructor({ ttlMs = 10 * 60_000, maxEntries = 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  store({ userId, location, result }) {
    if (
      typeof userId !== "string" || !userId ||
      !location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
      !Number.isFinite(location.accuracy) || location.accuracy <= 0 ||
      !Number.isFinite(Date.parse(location.timestamp)) ||
      result?.category !== "Nearby places" || !Number.isFinite(result.radiusMeters) ||
      !Array.isArray(result.results)
    ) return;

    this.entries.delete(userId);
    this.entries.set(userId, {
      location: {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy
      },
      radiusMeters: result.radiusMeters,
      result,
      expiresAt: this.now() + this.ttlMs
    });
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  get({ userId, location, category, radiusMeters }) {
    if (category !== "places" || typeof userId !== "string" || !userId) return null;
    const entry = this.entries.get(userId);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(userId);
      return null;
    }
    if (
      entry.result.category !== "Nearby places" ||
      entry.radiusMeters < radiusMeters ||
      !location ||
      !Number.isFinite(location.latitude) ||
      !Number.isFinite(location.longitude) ||
      !Number.isFinite(location.accuracy) ||
      location.accuracy <= 0 ||
      distanceMeters(entry.location, location) > Math.max(100, entry.location.accuracy + location.accuracy)
    ) return null;
    this.entries.delete(userId);
    this.entries.set(userId, entry);
    return entry.result;
  }

  clear(userId) {
    if (typeof userId !== "string" || !userId) return false;
    return this.entries.delete(userId);
  }
}
