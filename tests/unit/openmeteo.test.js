import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { OpenMeteoService } from "../../src/location/openMeteo.js";

function localIsoTime(timestamp, utcOffsetSeconds) {
  return new Date(timestamp + utcOffsetSeconds * 1000).toISOString().slice(0, 16);
}

test("Open-Meteo current observation converts its local timestamp using the returned UTC offset", async () => {
  const now = Date.now();
  const utcOffsetSeconds = -4 * 60 * 60;
  const service = new OpenMeteoService({
    fetchImpl: async () => Response.json({
      utc_offset_seconds: utcOffsetSeconds,
      current: {
        time: localIsoTime(now, utcOffsetSeconds),
        temperature_2m: 22,
        apparent_temperature: 23,
        relative_humidity_2m: 50,
        wind_speed_10m: 10,
        weather_code: 1
      },
      hourly: { time: [], temperature_2m: [], weather_code: [] }
    })
  });

  const result = await service.currentWeather({ latitude: 40.7, longitude: -74 });
  assert.ok(Math.abs(Date.parse(result.observedAt) - now) < 60_000);
});

test("Open-Meteo forecast returns UTC instants for local hourly timestamps", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const utcOffsetSeconds = 5 * 60 * 60 + 30 * 60;
  const expectedFuture = now + 60 * 60 * 1000;
  const service = new OpenMeteoService({
    fetchImpl: async () => Response.json({
      utc_offset_seconds: utcOffsetSeconds,
      current: {
        time: localIsoTime(now, utcOffsetSeconds),
        temperature_2m: 22,
        apparent_temperature: 23,
        relative_humidity_2m: 50,
        wind_speed_10m: 10,
        weather_code: 1
      },
      hourly: {
        time: [localIsoTime(expectedFuture, utcOffsetSeconds)],
        temperature_2m: [24],
        weather_code: [2]
      }
    })
  });

  const result = await service.forecast({ latitude: 19.1, longitude: 72.9 });
  assert.equal(result.periods.length, 1);
  assert.ok(Math.abs(Date.parse(result.periods[0].at) - expectedFuture) < 1_000);
});

test("Open-Meteo rejects local timestamps without the required timezone offset", async () => {
  const service = new OpenMeteoService({
    fetchImpl: async () => Response.json({
      hourly: {
        time: ["2026-12-12T17:00"],
        temperature_2m: [24],
        weather_code: [2]
      }
    })
  });

  await assert.rejects(() => service.forecast({ latitude: 0, longitude: 0 }), {
    code: "WEATHER_INVALID_RESPONSE",
    statusCode: 502
  });
});
