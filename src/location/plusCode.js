// Open Location Code (Plus Code) encoding, following Google's reference
// implementation (Apache-2.0). Codes are computed offline from coordinates,
// so they need no API key and work where street-address data is sparse.

const CODE_ALPHABET = "23456789CFGHJMPQRVWX";
const ENCODING_BASE = CODE_ALPHABET.length; // 20
const SEPARATOR = "+";
const SEPARATOR_POSITION = 8;
const PADDING_CHARACTER = "0";
const LATITUDE_MAX = 90;
const LONGITUDE_MAX = 180;
const MIN_DIGIT_COUNT = 2;
const MAX_DIGIT_COUNT = 15;
const PAIR_CODE_LENGTH = 10;
const PAIR_PRECISION = ENCODING_BASE ** 3;
const GRID_CODE_LENGTH = MAX_DIGIT_COUNT - PAIR_CODE_LENGTH;
const GRID_COLUMNS = 4;
const GRID_ROWS = 5;
const FINAL_LAT_PRECISION = PAIR_PRECISION * GRID_ROWS ** GRID_CODE_LENGTH;
const FINAL_LNG_PRECISION = PAIR_PRECISION * GRID_COLUMNS ** GRID_CODE_LENGTH;

function locationToIntegers(latitude, longitude) {
  let latVal = Math.floor(latitude * FINAL_LAT_PRECISION);
  latVal += LATITUDE_MAX * FINAL_LAT_PRECISION;
  if (latVal < 0) {
    latVal = 0;
  } else if (latVal >= 2 * LATITUDE_MAX * FINAL_LAT_PRECISION) {
    latVal = 2 * LATITUDE_MAX * FINAL_LAT_PRECISION - 1;
  }
  let lngVal = Math.floor(longitude * FINAL_LNG_PRECISION);
  lngVal += LONGITUDE_MAX * FINAL_LNG_PRECISION;
  if (lngVal < 0) {
    lngVal = (lngVal % (2 * LONGITUDE_MAX * FINAL_LNG_PRECISION))
      + 2 * LONGITUDE_MAX * FINAL_LNG_PRECISION;
  } else if (lngVal >= 2 * LONGITUDE_MAX * FINAL_LNG_PRECISION) {
    lngVal %= 2 * LONGITUDE_MAX * FINAL_LNG_PRECISION;
  }
  return [latVal, lngVal];
}

function encodeIntegers(latInt, lngInt, codeLength = PAIR_CODE_LENGTH) {
  codeLength = Math.min(MAX_DIGIT_COUNT, Number(codeLength));
  if (Number.isNaN(latInt) || Number.isNaN(lngInt) || Number.isNaN(codeLength)) {
    throw new Error("ValueError: Parameters are not numbers");
  }
  if (codeLength < MIN_DIGIT_COUNT || (codeLength < PAIR_CODE_LENGTH && codeLength % 2 === 1)) {
    throw new Error("IllegalArgumentException: Invalid Open Location Code length");
  }
  const code = new Array(MAX_DIGIT_COUNT + 1);
  code[SEPARATOR_POSITION] = SEPARATOR;

  if (codeLength > PAIR_CODE_LENGTH) {
    for (let i = MAX_DIGIT_COUNT - PAIR_CODE_LENGTH; i >= 1; i--) {
      const latDigit = latInt % GRID_ROWS;
      const lngDigit = lngInt % GRID_COLUMNS;
      code[SEPARATOR_POSITION + 2 + i] = CODE_ALPHABET.charAt(latDigit * GRID_COLUMNS + lngDigit);
      latInt = Math.floor(latInt / GRID_ROWS);
      lngInt = Math.floor(lngInt / GRID_COLUMNS);
    }
  } else {
    latInt = Math.floor(latInt / GRID_ROWS ** GRID_CODE_LENGTH);
    lngInt = Math.floor(lngInt / GRID_COLUMNS ** GRID_CODE_LENGTH);
  }

  code[SEPARATOR_POSITION + 1] = CODE_ALPHABET.charAt(latInt % ENCODING_BASE);
  code[SEPARATOR_POSITION + 2] = CODE_ALPHABET.charAt(lngInt % ENCODING_BASE);
  latInt = Math.floor(latInt / ENCODING_BASE);
  lngInt = Math.floor(lngInt / ENCODING_BASE);

  for (let i = PAIR_CODE_LENGTH / 2 + 1; i >= 0; i -= 2) {
    code[i] = CODE_ALPHABET.charAt(latInt % ENCODING_BASE);
    code[i + 1] = CODE_ALPHABET.charAt(lngInt % ENCODING_BASE);
    latInt = Math.floor(latInt / ENCODING_BASE);
    lngInt = Math.floor(lngInt / ENCODING_BASE);
  }

  if (codeLength >= SEPARATOR_POSITION) {
    return code.slice(0, codeLength + 1).join("");
  }
  return code.slice(0, codeLength).join("")
    + Array(SEPARATOR_POSITION - codeLength + 1).join(PADDING_CHARACTER) + SEPARATOR;
}

/**
 * Encode coordinates as a full 10-character Plus Code (e.g. "8FW4V75V+8Q").
 * Returns null for non-finite or out-of-range coordinates.
 */
export function encodePlusCode(latitude, longitude, codeLength = PAIR_CODE_LENGTH) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)
    || lat < -LATITUDE_MAX || lat > LATITUDE_MAX
    || lng < -LONGITUDE_MAX || lng > LONGITUDE_MAX) {
    return null;
  }
  const [latInt, lngInt] = locationToIntegers(lat, lng);
  return encodeIntegers(latInt, lngInt, codeLength);
}
