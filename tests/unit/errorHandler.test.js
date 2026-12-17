import "../helpers/setupEnv.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";
import { AppError } from "../../src/core/errors/AppError.js";

async function request(isProduction, thrower) {
  const app = express();
  app.get("/boom", (req, res, next) => next(thrower()));
  app.use(createErrorHandler({ isProduction }));
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/boom`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const leaky = () => new Error("connect ECONNREFUSED 10.0.3.7:27017 user=admin password=hunter2");

test("production: unexpected errors never leak their message, stack or debug fields", async () => {
  const { status, body } = await request(true, leaky);
  const raw = JSON.stringify(body);

  assert.equal(status, 500);
  assert.equal(body.error.code, "INTERNAL_ERROR");
  assert.equal(body.error.message, "An unexpected error occurred.");
  assert.doesNotMatch(raw, /ECONNREFUSED|hunter2|10\.0\.3\.7|stack|debugMessage/);
});

test("development: unexpected errors never expose debug messages to the client", async () => {
  const { body } = await request(false, leaky);
  assert.equal(body.error.debugMessage, undefined);
  assert.doesNotMatch(JSON.stringify(body), /ECONNREFUSED|10\.0\.3\.7/);
});

test("AppError messages and details are returned as authored", async () => {
  const { status, body } = await request(true, () => new AppError("Nope.", 403, "FORBIDDEN_THING", [{ field: "x" }]));
  assert.equal(status, 403);
  assert.deepEqual(body.error, { code: "FORBIDDEN_THING", message: "Nope.", details: [{ field: "x" }] });
});

test("provider diagnostics and API-key configuration details are hidden from clients", async () => {
  const { status, body } = await request(false, () => new AppError(
    "The Tavily API key was rejected. Check TAVILY_API_KEY.",
    502,
    "RESEARCH_AUTH_FAILED",
    { providerId: "tavily", apiKey: "private-test-value" }
  ));
  assert.equal(status, 502);
  assert.deepEqual(body.error, {
    code: "SERVICE_UNAVAILABLE",
    message: "The service is currently unavailable. Please try again later."
  });
  assert.doesNotMatch(JSON.stringify(body), /Tavily|TAVILY_API_KEY|tavily|private-test-value|providerId/);
});

test("duplicate-key, cast and validation errors map to safe 4xx responses", async () => {
  const dup = await request(true, () => Object.assign(new Error("E11000 dup key: { email: \"a@b.co\" }"), { code: 11000 }));
  assert.equal(dup.status, 409);
  assert.doesNotMatch(JSON.stringify(dup.body), /E11000|a@b\.co/);

  const cast = await request(true, () => Object.assign(new Error("Cast to ObjectId failed for value \"zzz\""), { name: "CastError" }));
  assert.equal(cast.status, 400);
  assert.equal(cast.body.error.code, "INVALID_IDENTIFIER");

  const validation = await request(true, () => Object.assign(new Error("path `email` is required"), { name: "ValidationError" }));
  assert.equal(validation.status, 400);
  assert.equal(validation.body.error.code, "VALIDATION_ERROR");
});

test("unknown library errors with a 4xx status get a generic message, not the library's text", async () => {
  const { status, body } = await request(true, () => Object.assign(new Error("secret internal detail"), { status: 403 }));
  assert.equal(status, 403);
  assert.equal(body.error.code, "FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(body), /secret internal detail/);
});

test("database-unavailable errors map to a clear 503 without leaking hosts", async () => {
  const net = await request(true, () => Object.assign(new Error("connect ECONNREFUSED 10.0.3.7:27017"), { name: "MongooseServerSelectionError" }));
  assert.equal(net.status, 503);
  assert.equal(net.body.error.code, "DATABASE_UNAVAILABLE");
  assert.match(net.body.error.message, /database connection is temporarily unavailable/i);
  assert.doesNotMatch(JSON.stringify(net.body), /ECONNREFUSED|10\.0\.3\.7/);

  const early = await request(true, () => new Error("Cannot call `users.findOne()` before initial connection is complete if `bufferCommands = false`."));
  assert.equal(early.status, 503);
  assert.equal(early.body.error.code, "DATABASE_UNAVAILABLE");
});
