import { OpenWeatherService } from "./openWeather.js";
import { OpenMeteoService } from "./openMeteo.js";
import { OpenStreetMapPlacesService } from "./openStreetMapPlaces.js";
import { GooglePlacesNearbyService } from "./googlePlacesNearby.js";
import { FallbackWeatherService } from "./FallbackWeatherService.js";
import { FallbackNearbyPlacesService } from "./FallbackNearbyPlacesService.js";

export function createLocationServices({ config, logger }) {
  const openMeteo = new OpenMeteoService();
  const openWeather = new OpenWeatherService({ apiKey: config.openWeatherApiKey });
  const useOpenWeather = config.openWeatherEnabled && openWeather.configured;
  const weather = new FallbackWeatherService({
    primary: useOpenWeather ? openWeather : openMeteo,
    fallback: useOpenWeather ? openMeteo : null,
    logger
  });

  const openStreetMap = new OpenStreetMapPlacesService();
  const googlePlaces = new GooglePlacesNearbyService({ apiKey: config.googlePlacesApiKey });
  const useGooglePlaces = config.googlePlacesEnabled && googlePlaces.configured;
  const nearby = new FallbackNearbyPlacesService({
    primary: useGooglePlaces ? googlePlaces : openStreetMap,
    fallback: useGooglePlaces ? openStreetMap : null,
    logger
  });

  return {
    weather,
    nearby,
    openStreetMap
  };
}
