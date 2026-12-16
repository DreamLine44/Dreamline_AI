import assert from "node:assert/strict";
import test from "node:test";
import { lifeMemoryDateRangeForQuery } from "../../src/life/lifeMemoryDates.js";

const now = new Date("2026-12-15T11:03:00.000Z");
const range = (query) => {
  const result = lifeMemoryDateRangeForQuery(query, now);
  return result && [result.start.toISOString(), result.end.toISOString()];
};

test("journal recall resolves relative day and week requests to UTC date ranges", () => {
  assert.deepEqual(range("What did I do yesterday?"), [
    "2026-12-14T00:00:00.000Z",
    "2026-12-15T00:00:00.000Z"
  ]);
  assert.deepEqual(range("Summarize last week"), [
    "2026-12-07T00:00:00.000Z",
    "2026-12-14T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What did I do last Friday?"), [
    "2026-12-11T00:00:00.000Z",
    "2026-12-12T00:00:00.000Z"
  ]);
});

test("journal recall supports explicit dates and month ranges", () => {
  assert.deepEqual(range("What did I buy on 2026-03-15?"), [
    "2026-03-15T00:00:00.000Z",
    "2026-03-16T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What did I do on December 15, 2026?"), [
    "2026-12-15T00:00:00.000Z",
    "2026-12-16T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What did I do on 15 March 2026?"), [
    "2026-03-15T00:00:00.000Z",
    "2026-03-16T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What happened last month?"), [
    "2026-11-01T00:00:00.000Z",
    "2026-12-01T00:00:00.000Z"
  ]);
  assert.equal(lifeMemoryDateRangeForQuery("Tell me about my goals.", now), null);
});

test("journal recall uses the user's time zone and matches named month ranges", () => {
  const yesterday = lifeMemoryDateRangeForQuery(
    "What did I spend yesterday?",
    new Date("2026-12-15T02:00:00.000Z"),
    "America/Los_Angeles"
  );
  assert.equal(yesterday.start.toISOString(), "2026-12-13T08:00:00.000Z");
  assert.equal(yesterday.end.toISOString(), "2026-12-14T08:00:00.000Z");
  assert.equal(yesterday.occurredStart.toISOString(), "2026-12-13T00:00:00.000Z");
  const january = lifeMemoryDateRangeForQuery("Summarize my spending in January 2026", now, "Africa/Banjul");
  assert.equal(january.start.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(january.end.toISOString(), "2026-02-01T00:00:00.000Z");
});

test("journal recall resolves a daily, weekly, or monthly cadence to the current period", () => {
  const daily = lifeMemoryDateRangeForQuery("Give me my daily ledger.", now);
  assert.equal(daily.start.toISOString(), "2026-12-15T00:00:00.000Z");
  assert.equal(daily.end.toISOString(), "2026-12-16T00:00:00.000Z");
  const weekly = lifeMemoryDateRangeForQuery("Give me my weekly ledger.", now);
  assert.equal(weekly.start.toISOString(), "2026-12-14T00:00:00.000Z");
  assert.equal(weekly.end.toISOString(), "2026-12-16T00:00:00.000Z");
  const monthly = lifeMemoryDateRangeForQuery("Give me my monthly ledger.", now);
  assert.equal(monthly.start.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(monthly.end.toISOString(), "2026-12-16T00:00:00.000Z");
});

test("journal recall resolves tomorrow, the day after, and next week in the user's time zone", () => {
  assert.deepEqual(range("What should I do tomorrow?"), [
    "2026-12-16T00:00:00.000Z",
    "2026-12-17T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What am I doing the day after tomorrow?"), [
    "2026-12-17T00:00:00.000Z",
    "2026-12-18T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What is planned for next week?"), [
    "2026-12-21T00:00:00.000Z",
    "2026-12-28T00:00:00.000Z"
  ]);
  assert.deepEqual(range("What do I have planned next Friday?"), [
    "2026-12-18T00:00:00.000Z",
    "2026-12-19T00:00:00.000Z"
  ]);

  const localTomorrow = lifeMemoryDateRangeForQuery(
    "What should I do tomorrow?",
    new Date("2026-12-15T02:00:00.000Z"),
    "America/Los_Angeles"
  );
  assert.equal(localTomorrow.start.toISOString(), "2026-12-15T08:00:00.000Z");
  assert.equal(localTomorrow.end.toISOString(), "2026-12-16T08:00:00.000Z");
  assert.equal(localTomorrow.occurredStart.toISOString(), "2026-12-15T00:00:00.000Z");
});
