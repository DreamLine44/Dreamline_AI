import { AppError } from "../../core/errors/AppError.js";

// Per-user usage limits and recording.
//
// Limits (0 or unset = off): daily tokens, monthly tokens, monthly spend in USD. Windows are UTC.
// Honest limits of this design:
//  - Spend counts only requests whose cost is KNOWN (provider-published prices). Free or unpriced
//    models count as zero spend, and requests with unknown cost are reported separately.
//  - Checking happens before a request and recording after it, so several requests in flight at
//    once can overshoot a limit slightly.
//  - We never claim to know a provider's own remaining quota; we only see 429/quota errors.

const startOfUtcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const startOfUtcMonth = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextUtcDay = (d) => new Date(startOfUtcDay(d).getTime() + 86_400_000);
const nextUtcMonth = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

export class UsageService {
  constructor({ store, limits = {}, warnAt = 0.8, now = () => new Date(), logger = { warn() {}, error() {} } }) {
    this.store = store;
    this.limits = { dailyTokens: limits.dailyTokens || 0, monthlyTokens: limits.monthlyTokens || 0, monthlySpendUsd: limits.monthlySpendUsd || 0 };
    this.warnAt = warnAt;
    this.now = now;
    this.logger = logger;
  }

  get limitsEnabled() {
    return Object.values(this.limits).some(Boolean);
  }

  /** Throws 429 USAGE_LIMIT_EXCEEDED when a limit is used up; otherwise returns warnings for limits nearly used up. */
  async checkLimits(userId) {
    if (!userId || !this.limitsEnabled) return { warnings: [], usage: null };
    const now = this.now();
    let day = null;
    let month = null;
    try {
      [day, month] = await Promise.all([
        this.limits.dailyTokens ? this.store.totals(userId, startOfUtcDay(now)) : null,
        this.limits.monthlyTokens || this.limits.monthlySpendUsd ? this.store.totals(userId, startOfUtcMonth(now)) : null
      ]);
    } catch (error) {
      this.logger.warn("ai_usage_limit_check_failed", { error: error?.message, userId });
      return { warnings: [], usage: null };
    }

    const checks = [
      { name: "daily_tokens", used: day?.totalTokens, limit: this.limits.dailyTokens, resetsAt: nextUtcDay(now), unit: "tokens" },
      { name: "monthly_tokens", used: month?.totalTokens, limit: this.limits.monthlyTokens, resetsAt: nextUtcMonth(now), unit: "tokens" },
      { name: "monthly_spend_usd", used: month?.costUsd, limit: this.limits.monthlySpendUsd, resetsAt: nextUtcMonth(now), unit: "USD" }
    ].filter((c) => c.limit);

    const warnings = [];
    for (const c of checks) {
      if (c.used >= c.limit) {
        throw new AppError("Your AI usage limit has been reached.", 429, "USAGE_LIMIT_EXCEEDED", { limit: c.name, used: c.used, max: c.limit, unit: c.unit, resetsAt: c.resetsAt.toISOString() });
      }
      if (c.used >= c.limit * this.warnAt) {
        warnings.push({ type: "usage_limit_approaching", limit: c.name, used: c.used, max: c.limit, unit: c.unit, resetsAt: c.resetsAt.toISOString() });
      }
    }
    return { warnings, usage: { dailyTokens: day?.totalTokens ?? null, monthlyTokens: month?.totalTokens ?? null, monthlySpendUsd: month?.costUsd ?? null, unknownCostRequestsThisMonth: month?.unknownCostRequests ?? null } };
  }

  /** Recording must never break the user's request: failures are logged, not thrown. */
  async record(entry) {
    try {
      return await this.store.insert(entry);
    } catch (error) {
      this.logger.error("ai_usage_record_failed", { error: error?.message, providerId: entry.providerId, status: entry.status });
      return null;
    }
  }

  summary(filters) {
    return this.store.summarize(filters);
  }
  history(filters) {
    return this.store.history(filters);
  }
}
