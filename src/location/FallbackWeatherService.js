import { AppError } from "../core/errors/AppError.js";
import { isProviderFallbackEligible } from "./fallbackPolicy.js";

export class FallbackWeatherService {
  constructor({ primary, fallback, logger }) {
    this.primary = primary;
    this.fallback = fallback;
    this.logger = logger;
  }

  get configured() {
    return Boolean(this.primary?.configured || this.fallback?.configured);
  }

  get provider() {
    return this.primary?.configured ? this.primary.id : this.fallback?.id ?? null;
  }

  get fallbackProvider() {
    return this.primary?.configured && this.fallback?.configured ? this.fallback.id : null;
  }

  async currentWeather(input) {
    return this.#run("currentWeather", input);
  }

  async forecast(input) {
    return this.#run("forecast", input);
  }

  async #run(method, input) {
    if (this.primary?.configured && typeof this.primary[method] === "function") {
      try {
        return await this.primary[method](input);
      } catch (error) {
        if (!this.fallback?.configured || !isProviderFallbackEligible(error)) throw error;
        this.logger.warn("Primary weather provider failed; using fallback", {
          provider: this.primary.id,
          fallbackProvider: this.fallback.id,
          errorCode: error?.code ?? "WEATHER_PROVIDER_FAILED"
        });
        return this.fallback[method](input);
      }
    }

    if (this.fallback?.configured && typeof this.fallback[method] === "function") {
      return this.fallback[method](input);
    }
    throw new AppError("Local weather is currently unavailable.", 503, "WEATHER_UNAVAILABLE");
  }
}
