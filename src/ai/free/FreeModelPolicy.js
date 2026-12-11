export class FreeModelPolicy {
  constructor({ catalog, enabled = true, logger = { info() {}, warn() {}, error() {}, debug() {} } } = {}) {
    this.catalog = catalog;
    this.enabled = enabled;
    this.logger = logger;
  }

  isEligible(model) {
    if (!this.enabled) return { eligible: true, reason: "free_only_disabled" };
    if (!model || model.status !== "available") return { eligible: false, reason: "model_not_available" };

    if (model.providerId === "groq") {
      return { eligible: true, reason: "groq_free_quota" };
    }

    if (model.providerId === "openrouter" || model.providerId === "unorouter") {
      if (!model.id.endsWith(":free")) return { eligible: false, reason: "model_id_not_free" };
      const pricing = model.pricing;
      if (
        !pricing ||
        !Number.isFinite(pricing.inputPerMillionTokens) ||
        !Number.isFinite(pricing.outputPerMillionTokens) ||
        pricing.inputPerMillionTokens !== 0 ||
        pricing.outputPerMillionTokens !== 0
      ) {
        return { eligible: false, reason: "pricing_not_verified_zero" };
      }
      if (model.providerId === "unorouter" && pricing.freeEligible !== true) {
        return { eligible: false, reason: "catalog_free_flag_missing" };
      }
      return { eligible: true, reason: "verified_zero_pricing" };
    }

    if (model.providerId === "gemini" || model.providerId === "cloudflare") {
      if (!this.catalog?.isFree(model.providerId, model.id)) {
        return { eligible: false, reason: "official_free_catalog_not_verified" };
      }
      return { eligible: true, reason: "official_free_catalog" };
    }

    return { eligible: false, reason: "provider_not_free_eligible" };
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
