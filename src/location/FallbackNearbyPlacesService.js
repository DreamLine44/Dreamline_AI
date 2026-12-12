import { isProviderFallbackEligible } from "./fallbackPolicy.js";

export class FallbackNearbyPlacesService {
  constructor({ primary, fallback, logger }) {
    this.primary = primary;
    this.fallback = fallback;
    this.logger = logger;
  }

  get provider() {
    return this.primary?.provider ?? null;
  }

  get fallbackProvider() {
    return this.fallback?.provider ?? null;
  }

  async searchNearby(input) {
    try {
      return await this.primary.searchNearby(input);
    } catch (error) {
      if (!this.fallback || !isProviderFallbackEligible(error)) throw error;
      this.logger.warn("Primary nearby-places provider failed; using fallback", {
        provider: this.primary.provider,
        fallbackProvider: this.fallback.provider,
        errorCode: error?.code ?? "NEARBY_SEARCH_FAILED"
      });
      return this.fallback.searchNearby(input);
    }
  }
}
