export class FreeModelPolicy {
  constructor({ catalog, enabled = true, logger = { info() {}, warn() {}, error() {}, debug() {} } } = {}) {
    this.catalog = catalog;
    this.enabled = enabled;
    this.logger = logger;
  }

  isEligible(model, provider) {
    if (!this.enabled) return { eligible: true, reason: "free_only_disabled" };
    if (!model || model.status !== "available") return { eligible: false, reason: "model_not_available" };
    if (typeof provider?.freeEligibility !== "function") {
      return { eligible: false, reason: "provider_free_eligibility_missing" };
    }
    let result;
    try {
      result = provider.freeEligibility(model);
    } catch (error) {
      this.logger.warn("provider_free_eligibility_failed", {
        providerId: model.providerId,
        errorName: error?.name ?? "Error"
      });
      return { eligible: false, reason: "provider_free_eligibility_error" };
    }
    if (!result || typeof result.eligible !== "boolean" || typeof result.reason !== "string") {
      return { eligible: false, reason: "provider_free_eligibility_invalid" };
    }
    return result;
  }

  refresh(options) {
    return this.enabled ? this.catalog?.refresh(options) ?? Promise.resolve([]) : Promise.resolve([]);
  }

  start(options) {
    if (this.enabled) this.catalog?.start(options);
  }

  stop() {
    this.catalog?.stop();
  }

  describe() {
    return {
      enabled: this.enabled,
      catalog: this.catalog?.describe() ?? { providers: {} }
    };
  }
}
