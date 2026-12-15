import assert from "node:assert/strict";
import test from "node:test";
import { encodePlusCode } from "../../src/location/plusCode.js";

// Reference vectors from Google's open-location-code encoding.csv test data.
test("encodes known Plus Code vectors", () => {
  assert.equal(encodePlusCode(47.365590, 8.524997), "8FVC9G8F+6X");
  assert.equal(encodePlusCode(47.365590, 8.524997, 11), "8FVC9G8F+6XQ");
  assert.equal(encodePlusCode(20.3700625, 2.7821875), "7FG49QCJ+2V");
  assert.equal(encodePlusCode(20.3701125, 2.782234375, 11), "7FG49QCJ+2VX");
  assert.equal(encodePlusCode(47.0000625, 8.0000625), "8FVC2222+22");
  assert.equal(encodePlusCode(-41.2730625, 174.7859375), "4VCPPQGP+Q9");
  assert.equal(encodePlusCode(35.6, 3.033), "8F75J22M+26");
  assert.equal(encodePlusCode(1, 1, 11), "6FH32222+222");
});

test("returns null for invalid coordinates", () => {
  assert.equal(encodePlusCode(Number.NaN, 0), null);
  assert.equal(encodePlusCode(91, 0), null);
  assert.equal(encodePlusCode(0, 181), null);
  assert.equal(encodePlusCode(undefined, 0), null);
});
