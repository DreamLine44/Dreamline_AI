import { OpenWeatherService } from "./openWeather.js";
import { OpenMeteoService } from "./openMeteo.js";
import { PlacesEngine } from "./placesEngine.js";
import { FallbackWeatherService } from "./FallbackWeatherService.js";
import { MongoLocationProviderQuota } from "./MongoLocationProviderQuota.js";
import { NominatimReverseGeocodeService } from "./nominatimReverseGeocode.js";

export function createLocationServices({ config, logger, quotaStore }) {
  const openMeteo = new OpenMeteoService();
  const openWeather = new OpenWeatherService({ apiKey: config.openWeatherApiKey });
  const useOpenWeather = config.openWeatherEnabled && openWeather.configured;
  const weather = new FallbackWeatherService({
    primary: useOpenWeather ? openWeather : openMeteo,
    fallback: useOpenWeather ? openMeteo : null,
    logger
  });

  const places = new PlacesEngine({
    config,
    timeoutMs: config.locationTimeoutMs,
    cacheTtlSeconds: config.locationCacheTtlSeconds,
    defaultRadiusMeters: config.defaultNearbyRadiusMeters,
    quotaStore: quotaStore ?? new MongoLocationProviderQuota({ config }),
    ...(config.nominatimFallbackEnabled
      ? { nominatim: new NominatimReverseGeocodeService() }
      : {}),
    logger
  });

  return {
    weather,
    nearby: places,
    reverseGeocoder: places
  };
}
