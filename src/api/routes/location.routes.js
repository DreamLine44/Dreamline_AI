import { Router } from "express";
import { AppError } from "../../core/errors/AppError.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { clientAbortScope } from "../../core/http/sse.js";
import { LOCATION_MAX_AGE_MS, NEARBY_MAX_ACCURACY_METERS } from "../../location/locationQuality.js";
import { nearbyPlaceCategories, nearbyPlaceRadii } from "../../location/placesEngine.js";
import {
  createProviderAwareLocationLimiter,
  nearbyProviderCandidates,
  reverseGeocodeProviderCandidates
} from "../../location/providerRateLimit.js";

const COORDINATE_KEYS = new Set(["latitude", "longitude"]);
const GEOCODE_KEYS = new Set([...COORDINATE_KEYS, "precise", "forceRefresh"]);
const NEARBY_KEYS = new Set([...COORDINATE_KEYS, "accuracy", "timestamp", "category", "query", "radiusMeters", "remember"]);

function requireAdmin(req) {
  if (req.auth?.role !== "admin") {
    throw new AppError("Not found.", 404, "NOT_FOUND");
  }
}

function publicWeather(result) {
  const { provider, ...publicResult } = result;
  return publicResult;
}

function publicGeocode(result) {
  const { provider, providerMatches, ignoredProviders, ...publicResult } = result;
  return {
    ...publicResult,
    ...(Array.isArray(providerMatches) && providerMatches.length > 0
      ? { hasAlternativeMatch: true }
      : {})
  };
}

function publicNearbyPlace(place) {
  const { provider, providers, ...publicPlace } = place;
  return {
    ...publicPlace,
    mapEligible: provider !== "google_places" && !providers?.includes("google_places")
  };
}

function publicNearby(result) {
  const { provider, providers, unavailableProviders, results, ...publicResult } = result;
  const sourceMetadata = Array.isArray(providers) ? providers : [];
  const attributions = sourceMetadata.map(({ attribution, attributionUrl }) => ({ attribution, attributionUrl }));
  const fallbackAttribution = !sourceMetadata.length && result.attribution && result.attributionUrl
    ? [{ attribution: result.attribution, attributionUrl: result.attributionUrl }]
    : [];
  const mapAttributions = sourceMetadata.length
    ? sourceMetadata
      .filter((source) => source.id !== "google_places")
      .map(({ attribution, attributionUrl }) => ({ attribution, attributionUrl }))
    : provider !== "google_places" ? fallbackAttribution : [];

  return {
    ...publicResult,
    results: Array.isArray(results) ? results.map(publicNearbyPlace) : [],
    attributions: attributions.length ? attributions : fallbackAttribution,
    mapAttributions,
    hasUnavailableSources: Array.isArray(unavailableProviders) && unavailableProviders.length > 0
  };
}

export function createLocationRouter({
  authenticate = requireAuth,
  resolveWeather = (req) => req.app.locals.openWeather,
  resolveGeocoder = (req) => req.app.locals.reverseGeocoder,
  resolvePlaces = (req) => req.app.locals.nearbyPlaces
} = {}) {
  const router = Router();
  const weatherLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    message: "Local weather checks are limited to 10 per hour. Please try again later.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });
  const placesLimit = createProviderAwareLocationLimiter({
    resolveProvider: (req) => {
      const service = resolvePlaces(req);
      return nearbyProviderCandidates(service, req.body?.radiusMeters, req.body?.query);
    }
  });
  const geocodeLimit = createProviderAwareLocationLimiter({
    resolveProvider: (req) => reverseGeocodeProviderCandidates(resolveGeocoder(req))
  });
  const forecastLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: "Weather forecasts are limited to 5 per hour. Please try again later.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });

  router.get("/nearby-provider", authenticate, (req, res) => {
    requireAdmin(req);
    const service = resolvePlaces(req);
    res.status(200).json({
      success: true,
      data: { provider: service?.provider ?? "unconfigured" }
    });
  });

  router.get("/providers", authenticate, (req, res) => {
    requireAdmin(req);
    const weather = resolveWeather(req);
    const places = resolvePlaces(req);
    const geocoder = resolveGeocoder(req);
    res.status(200).json({
      success: true,
      data: {
        weather: {
          provider: weather?.provider ?? null,
          fallbackProvider: weather?.fallbackProvider ?? null
        },
        nearby: {
          provider: places?.provider ?? "unconfigured",
          fallbackProvider: places?.fallbackProvider ?? null,
          providers: places?.providerStatuses ?? []
        },
        reverseGeocoding: {
          provider: geocoder?.reverseProvider ?? null,
          providers: geocoder?.reverseProviderStatuses ?? []
        }
      }
    });
  });

  router.post("/forecast", authenticate, forecastLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (
      Object.keys(body).some((key) => !COORDINATE_KEYS.has(key)) ||
      typeof body.latitude !== "number" || !Number.isFinite(body.latitude) ||
      body.latitude < -90 || body.latitude > 90 ||
      typeof body.longitude !== "number" || !Number.isFinite(body.longitude) ||
      body.longitude < -180 || body.longitude > 180
    ) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }
    const service = resolveWeather(req);
    if (!service?.configured) {
      throw new AppError("Local weather is currently unavailable.", 503, "WEATHER_UNAVAILABLE");
    }
    res.status(200).json({
      success: true,
      data: publicWeather(await service.forecast({ latitude: body.latitude, longitude: body.longitude }))
    });
  }));
  router.post("/reverse-geocode", authenticate, geocodeLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (
      Object.keys(body).some((key) => !GEOCODE_KEYS.has(key)) ||
      typeof body.latitude !== "number" || !Number.isFinite(body.latitude) ||
      body.latitude < -90 || body.latitude > 90 ||
      typeof body.longitude !== "number" || !Number.isFinite(body.longitude) ||
      body.longitude < -180 || body.longitude > 180 ||
      (body.precise !== undefined && typeof body.precise !== "boolean") ||
      (body.forceRefresh !== undefined && typeof body.forceRefresh !== "boolean")
    ) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }

    const service = resolveGeocoder(req);
    if (!service) throw new AppError("Location lookup is not available.", 503, "REVERSE_GEOCODE_UNAVAILABLE");
    const result = await service.reverseGeocode({
      latitude: body.latitude,
      longitude: body.longitude,
      precise: body.precise ?? false,
      forceRefresh: body.forceRefresh ?? false
    });
    res.status(200).json({ success: true, data: publicGeocode(result) });
  }));

  router.post("/weather", authenticate, weatherLimit, asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    if (
      Object.keys(body).some((key) => !COORDINATE_KEYS.has(key)) ||
      typeof body.latitude !== "number" || !Number.isFinite(body.latitude) ||
      body.latitude < -90 || body.latitude > 90 ||
      typeof body.longitude !== "number" || !Number.isFinite(body.longitude) ||
      body.longitude < -180 || body.longitude > 180
    ) {
      throw new AppError("Provide valid latitude and longitude coordinates.", 400, "INVALID_LOCATION");
    }

    const service = resolveWeather(req);
    if (!service?.configured) {
      throw new AppError("Local weather is currently unavailable.", 503, "WEATHER_UNAVAILABLE");
    }

    const weather = await service.currentWeather({
      latitude: body.latitude,
      longitude: body.longitude
    });
    res.status(200).json({ success: true, data: publicWeather(weather) });
  }));

  router.post("/nearby", authenticate, placesLimit, asyncHandler(async (req, res) => {
    const scope = clientAbortScope(req, res);
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      if (
        Object.keys(body).some((key) => !NEARBY_KEYS.has(key)) ||
        typeof body.latitude !== "number" || !Number.isFinite(body.latitude) ||
        body.latitude < -90 || body.latitude > 90 ||
        typeof body.longitude !== "number" || !Number.isFinite(body.longitude) ||
        body.longitude < -180 || body.longitude > 180 ||
        typeof body.accuracy !== "number" || !Number.isFinite(body.accuracy) || body.accuracy <= 0 ||
        typeof body.timestamp !== "string" || !Number.isFinite(Date.parse(body.timestamp)) ||
        typeof body.category !== "string" || !Object.hasOwn(nearbyPlaceCategories, body.category) ||
        (body.query !== undefined && (typeof body.query !== "string" || body.query.length > 100 || /[\u0000-\u001f\u007f]/.test(body.query))) ||
        (typeof body.query === "string" && body.query.trim().length === 1) ||
        (body.radiusMeters !== undefined && !nearbyPlaceRadii.includes(body.radiusMeters)) ||
        (body.remember !== undefined && typeof body.remember !== "boolean") ||
        (body.remember === true && (body.category !== "places" || Boolean(body.query?.trim())))
      ) {
        throw new AppError("Provide a fresh device location with accuracy, a supported category, and a valid radius.", 400, "INVALID_NEARBY_SEARCH");
      }
      const locationAge = Date.now() - Date.parse(body.timestamp);
      if (locationAge < -60_000 || locationAge > LOCATION_MAX_AGE_MS) {
        throw new AppError("The device location is stale. Update it and try again.", 400, "STALE_LOCATION_CONTEXT");
      }
      if (body.accuracy > NEARBY_MAX_ACCURACY_METERS) {
        throw new AppError(`Nearby search requires a device-reported accuracy of ±${NEARBY_MAX_ACCURACY_METERS} m or better. Your current reading is ±${Math.round(body.accuracy)} m.`, 422, "LOCATION_TOO_IMPRECISE");
      }

      const service = resolvePlaces(req);
      if (!service) throw new AppError("Nearby places are not available.", 503, "NEARBY_SEARCH_UNAVAILABLE");
      const result = await service.searchNearby({
        latitude: body.latitude,
        longitude: body.longitude,
        category: body.category,
        ...(typeof body.query === "string" && body.query.trim() ? { query: body.query.trim() } : {}),
        radiusMeters: body.radiusMeters ?? service.defaultRadiusMeters ?? 1000,
        signal: scope.signal
      });
      if (scope.signal.aborted || res.destroyed) return;
      res.status(200).json({ success: true, data: publicNearby(result) });
    } catch (error) {
      if (!scope.signal.aborted && !res.destroyed) throw error;
    } finally {
      scope.dispose();
    }
  }));

  router.delete("/nearby-context", authenticate, (req, res) => {
    res.status(200).json({ success: true, data: { cleared: false } });
  });

  return router;
}

export default createLocationRouter();
