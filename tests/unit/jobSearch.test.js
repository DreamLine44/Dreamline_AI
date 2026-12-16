import assert from "node:assert/strict";
import test from "node:test";
import { createJobSearchQuery, normalizeJobOpportunities } from "../../src/research/jobSearch.js";

const now = Date.parse("2026-06-01T00:00:00.000Z");

test("job queries retain the requested location and cover a broad range of levels", () => {
  const query = createJobSearchQuery("nurse", "The Gambia", now);
  assert.match(query, /"nurse"/);
  assert.match(query, /"The Gambia"/);
  assert.match(query, /2026 recent new current openings/);
  assert.match(query, /entry-level internship junior experienced senior/);
});

test("job leads deduplicate source URLs and extract only details supported by the excerpt", () => {
  const opportunities = normalizeJobOpportunities([
    {
      provider: "tavily",
      rank: 0,
      sources: [
        {
          title: "Registered Nurse - Acme",
          url: "https://jobs.example/nurse#apply",
          publishedAt: "2026-05-28T00:00:00.000Z",
          content: "Employer: Acme Clinic. Location: Banjul. Applications are open. Application deadline: 30 June 2026. Salary: GMD 20,000/month. Contact hr@acme.gm or phone +220 1234567."
        },
        {
          title: "Duplicate",
          url: "https://jobs.example/nurse",
          content: "A duplicate indexed by another result."
        },
        {
          title: "Unclear role",
          url: "https://jobs.example/unclear",
          content: "A role with no stated employer, deadline, salary or contact information."
        },
        {
          title: "Closed role",
          url: "https://jobs.example/closed",
          content: "Applications closed; position filled."
        }
      ]
    }
  ], { role: "nurse", location: "The Gambia", now });

  assert.equal(opportunities.length, 3);
  assert.equal(opportunities[0].title, "Registered Nurse - Acme");
  assert.equal(opportunities[0].employer, "Acme Clinic");
  assert.equal(opportunities[0].location, "Banjul");
  assert.equal(opportunities[0].requestedLocation, "The Gambia");
  assert.equal(opportunities[0].recruitingStatus, "open_claimed");
  assert.equal(opportunities[0].deadline, "30 June 2026");
  assert.equal(opportunities[0].deadlineAt, "2026-06-30T00:00:00.000Z");
  assert.equal(opportunities[0].deadlinePassed, false);
  assert.equal(opportunities[0].salary, "GMD 20,000/month");
  assert.equal(opportunities[0].source.freshness, "recent");
  assert.deepEqual(opportunities[0].contacts.emails, ["hr@acme.gm"]);
  assert.deepEqual(opportunities[0].contacts.phones, ["+220 1234567"]);
  assert.equal(opportunities[1].recruitingStatus, "unverified");
  assert.equal(opportunities[1].employer, null);
  assert.equal(opportunities[1].deadline, null);
  assert.equal(opportunities[2].recruitingStatus, "closed_claimed");
});

test("recent job sources outrank undated and stale pages, even when stale pages claim to be open", () => {
  const opportunities = normalizeJobOpportunities([{
    provider: "exa",
    rank: 0,
    sources: [
      {
        title: "Old open listing",
        url: "https://jobs.example/old-open",
        publishedAt: "2025-01-01T00:00:00.000Z",
        content: "Currently hiring."
      },
      {
        title: "Recent unverified listing",
        url: "https://jobs.example/recent",
        publishedAt: "2026-05-28T00:00:00.000Z",
        content: "A new role is listed."
      },
      {
        title: "Undated open listing",
        url: "https://jobs.example/undated-open",
        content: "Applications are open."
      },
      {
        title: "Older open listing",
        url: "https://jobs.example/older-open",
        publishedAt: "2026-03-01T00:00:00.000Z",
        content: "Currently hiring."
      }
    ]
  }], { role: "analyst", location: "Europe", now });

  assert.deepEqual(opportunities.map(({ title }) => title), [
    "Recent unverified listing",
    "Undated open listing",
    "Older open listing",
    "Old open listing"
  ]);
  assert.deepEqual(opportunities.map(({ source }) => source.freshness), ["recent", "undated", "older", "stale"]);
});

test("job leads prioritize explicitly open roles and nearer future deadlines", () => {
  const opportunities = normalizeJobOpportunities([{
    provider: "exa",
    rank: 0,
    sources: [
      { title: "Later deadline", url: "https://jobs.example/later", content: "Apply now. Deadline: 30 August 2026." },
      { title: "Sooner deadline", url: "https://jobs.example/sooner", content: "Applications open. Apply by 10 July 2026." },
      { title: "Unknown status", url: "https://jobs.example/unknown", content: "A new role is listed." },
      { title: "Expired listing", url: "https://jobs.example/expired", content: "Apply now. Deadline: 30 April 2026." }
    ]
  }], { role: "analyst", location: "Europe", now });

  assert.deepEqual(opportunities.map(({ title }) => title), [
    "Sooner deadline",
    "Later deadline",
    "Unknown status",
    "Expired listing"
  ]);
});

test("a deadline on the current UTC date is not marked as passed", () => {
  const opportunities = normalizeJobOpportunities([{
    provider: "exa",
    rank: 0,
    sources: [{
      title: "Closing today",
      url: "https://jobs.example/today",
      content: "Applications open. Deadline: 1 June 2026."
    }]
  }], { role: "analyst", location: "Europe", now: Date.parse("2026-06-01T10:00:00.000Z") });

  assert.equal(opportunities[0].deadlinePassed, false);
});
