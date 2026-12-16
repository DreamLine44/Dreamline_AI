import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createProjectRouter } from "../../src/api/routes/project.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";
import { readProjectArchive } from "../../src/projects/projectArchive.js";

async function makeZip(entries) {
  const { ZipFile } = await import("yazl");
  const zip = new ZipFile();
  for (const [filePath, content] of entries) zip.addBuffer(Buffer.from(content), filePath);
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function withServer(service, run) {
  const app = express();
  app.use((req, res, next) => {
    req.id = "request-project-test";
    next();
  });
  app.use("/api/v1/projects", createProjectRouter({
    authenticate(req, res, next) {
      req.auth = { userId: "user-project-test" };
      next();
    },
    resolveService: () => service
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/v1/projects`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function projectForm(archive, confirm = true) {
  const body = new FormData();
  body.append("project", new Blob([archive], { type: "application/zip" }), "sample.zip");
  if (confirm) body.append("confirmProviderProcessing", "true");
  return body;
}

test("project audit requires provider consent before contacting the AI", async () => {
  let called = false;
  await withServer({
    async generate() {
      called = true;
      throw new Error("should not be called");
    }
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/audit`, {
      method: "POST",
      body: projectForm(await makeZip([["src/app.js", "const x = 1;"]]), false)
    });
    const body = await response.json();

    assert.equal(response.status, 400);
    assert.equal(body.error.code, "PROJECT_PROVIDER_CONSENT_REQUIRED");
    assert.equal(called, false);
  });
});

test("project audit returns a downloadable patched ZIP and audit report", async () => {
  const calls = [];
  await withServer({
    async generate(input) {
      calls.push(input);
      return {
        text: JSON.stringify({
          summary: "Reviewed one source file.",
          findings: [{
            severity: "medium",
            file: "src/app.js",
            line: 1,
            issue: "Example test finding.",
            recommendation: "Review the changed expression."
          }],
          patches: [{
            file: "src/app.js",
            oldText: "const x = 1;",
            newText: "const x = 2;",
            explanation: "Example test patch."
          }]
        })
      };
    }
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/audit`, {
      method: "POST",
      body: projectForm(await makeZip([
        ["src/app.js", "const x = 1;\n"],
        [".env", "API_KEY=keep-this-out-of-the-model"],
        ["README.md", "# Project"]
      ]))
    });
    const archive = Buffer.from(await response.arrayBuffer());
    const files = await readProjectArchive(archive);
    const contents = new Map(files.map((file) => [file.path, file.buffer.toString("utf8")]));

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/zip/);
    assert.equal(response.headers.get("x-project-files-reviewed"), "2");
    assert.equal(response.headers.get("x-project-files-changed"), "1");
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0].messages[1].content, /API_KEY|keep-this-out-of-the-model/);
    assert.equal(contents.get("src/app.js"), "const x = 2;\n");
    assert.equal(contents.get(".env"), "API_KEY=keep-this-out-of-the-model");
    assert.match(contents.get("DREAMLINE_AI_AUDIT_REPORT.md"), /Example test finding/);
    assert.match(contents.get("DREAMLINE_AI_AUDIT_REPORT.md"), /\.env.*sensitive file name/);
  });
});

test("project audit accepts one source file upload", async () => {
  await withServer({
    async generate() {
      return { text: JSON.stringify({ summary: "Reviewed the file.", findings: [], patches: [] }) };
    }
  }, async (baseUrl) => {
    const body = new FormData();
    body.append("project", new Blob(["const answer = 42;"], { type: "text/javascript" }), "answer.js");
    body.append("confirmProviderProcessing", "true");
    const response = await fetch(`${baseUrl}/audit`, { method: "POST", body });
    const archive = await readProjectArchive(Buffer.from(await response.arrayBuffer()));

    assert.equal(response.status, 200);
    assert.ok(archive.some((file) => file.path === "answer.js" && file.buffer.toString("utf8") === "const answer = 42;"));
  });
});
