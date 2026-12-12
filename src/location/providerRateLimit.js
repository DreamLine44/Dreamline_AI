import { createRateLimiter } from "../core/middleware/rateLimit.js";

const HOURLY_LIMITS = Object.freeze({
  geoapify: 60,
  locationiq: 60,
  tomtom: 10,
  google_places: 5,
  unconfigured: 5
});
const appIds = new WeakMap();
let nextAppId = 1;
function appScopedKey(req) {
  let appId = appIds.get(req.app);
  if (!appId) {
    appId = nextAppId++;
    appIds.set(req.app, appId);
  }
  return `${appId}:${req.auth?.userId ?? req.ip}`;
}

const providerLimiters = new Map(Object.entries(HOURLY_LIMITS).map(([provider, limit]) => [
    provider,
    createRateLimiter({
      windowMs: 60 * 60 * 1000,
      limit,
      message: `Location lookups through ${provider} are limited to ${limit} per hour.`,
      keyGenerator: appScopedKey
    })
]));

function configuredProviderIds(service, statusProperty, fallbackProperty) {
  const statuses = service?.[statusProperty];
  if (Array.isArray(statuses)) {
    return statuses.filter((provider) => provider.configured).map((provider) => provider.id);
  }
  return service?.[fallbackProperty];
}

export function nearbyProviderCandidates(service) {
  return configuredProviderIds(service, "providerStatuses", "provider");
}

export function reverseGeocodeProviderCandidates(service) {
  return configuredProviderIds(service, "reverseProviderStatuses", "reverseProvider");
}

export function createProviderAwareLocationLimiter({ resolveProvider }) {
  return (req, res, next) => {
    const resolved = resolveProvider(req);
    const candidates = Array.isArray(resolved) ? resolved : [resolved];
    const provider = candidates
      .filter((candidate) => Object.hasOwn(HOURLY_LIMITS, candidate))
      .sort((first, second) => HOURLY_LIMITS[first] - HOURLY_LIMITS[second])[0] ?? "unconfigured";
    const limiter = providerLimiters.get(provider) ?? providerLimiters.get("unconfigured");
    return limiter(req, res, next);
  };
}

export const nearbyProviderLimits = HOURLY_LIMITS;
