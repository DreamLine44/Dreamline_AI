import assert from "node:assert/strict";
import test from "node:test";
import { FreeModelPolicy } from "../../src/ai/free/FreeModelPolicy.js";

const model = (providerId, id, pricing) => ({
  providerId,
  id,
  status: "available",
  pricing
});

test("central free-only policy delegates to provider-owned eligibility", () => {
  const policy = new FreeModelPolicy({ enabled: true });
  const provider = {
    freeEligibility: (candidate) => candidate.id === "free-model"
      ? { eligible: true, reason: "provider_verified" }
      : { eligible: false, reason: "provider_rejected" }
  };
  assert.equal(policy.isEligible(model("future", "free-model"), provider).eligible, true);
  assert.equal(policy.isEligible(model("future", "paid-model"), provider).reason, "provider_rejected");
});

test("central free-only policy fails closed when a provider has no eligibility contract", () => {
  const policy = new FreeModelPolicy({ enabled: true });
  assert.equal(policy.isEligible(model("future", "model"), {}).reason, "provider_free_eligibility_missing");
  assert.equal(policy.isEligible(model("future", "model"), { freeEligibility: () => undefined }).reason, "provider_free_eligibility_invalid");
  assert.equal(policy.isEligible(model("future", "model"), {
    freeEligibility: () => {
      throw new Error("broken provider contract");
    }
  }).reason, "provider_free_eligibility_error");
});

test("disabled free-only mode is explicit and does not call provider eligibility", () => {
  const policy = new FreeModelPolicy({ enabled: false });
  const provider = {
    freeEligibility: () => {
      throw new Error("must not run");
    }
  };
  assert.deepEqual(policy.isEligible(model("future", "model"), provider), {
    eligible: true,
    reason: "free_only_disabled"
  });
});
