import assert from "node:assert/strict";
import test from "node:test";
import { auditProjectFiles } from "../../src/projects/projectAuditService.js";
import { readProjectArchive, writeProjectArchive } from "../../src/projects/projectArchive.js";

async function makeZip(entries) {
  const zip = new (await import("yazl")).ZipFile();
  for (const [filePath, content] of entries) {
    zip.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(content), filePath);
  }
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("project audit skips likely secrets, applies only exact fixes, and reports file coverage", async () => {
  const files = await readProjectArchive(await makeZip([
    ["src/app.js", "const value = 1;\n"],
    [".env", "API_KEY=not-for-ai"],
    ["node_modules/pkg/index.js", "module.exports = true;"],
    ["assets/logo.png", Buffer.from([0, 1, 2])]
  ]));
  let received;
  const service = {
    async generate(input) {
      received = input;
      return {
        text: JSON.stringify({
          summary: "Reviewed the application source.",
          findings: [{
            severity: "low",
            file: "src/app.js",
            line: 1,
            issue: "The value can be declared as a constant.",
            recommendation: "Use a constant."
          }],
          patches: [{
            file: "src/app.js",
            oldText: "const value = 1;",
            newText: "const value = 2;",
            explanation: "Demonstrate exact patching."
          }]
        })
      };
    }
  };

  const audited = await auditProjectFiles({
    files,
    service,
    userId: "user-1",
    requestId: "request-1",
    signal: new AbortController().signal
  });
  const output = await readProjectArchive(await writeProjectArchive(audited.files, audited.report));
  const outputByPath = new Map(output.map((file) => [file.path, file.buffer.toString("utf8")]));

  assert.equal(received.requestType, "project_audit");
  assert.equal(received.userId, "user-1");
  assert.match(received.messages[1].content, /src\/app\.js/);
  assert.doesNotMatch(received.messages[1].content, /\.env|API_KEY|node_modules/);
  assert.equal(audited.summary.reviewed, 1);
  assert.equal(audited.summary.changed, 1);
  assert.equal(outputByPath.get("src/app.js"), "const value = 2;\n");
  assert.equal(outputByPath.get(".env"), "API_KEY=not-for-ai");
  assert.match(outputByPath.get("DREAMLINE_AI_AUDIT_REPORT.md"), /Files present in uploaded archive: 4/);
  assert.match(outputByPath.get("DREAMLINE_AI_AUDIT_REPORT.md"), /\.env.*sensitive file name/);
  assert.match(outputByPath.get("DREAMLINE_AI_AUDIT_REPORT.md"), /node_modules.*dependency, build, or tool directory/);
});

test("ambiguous patches are not applied and are listed in the report", async () => {
  const files = [{ path: "src/repeat.js", buffer: Buffer.from("x++; x++;\n") }];
  const audited = await auditProjectFiles({
    files,
    service: {
      async generate() {
        return {
          text: JSON.stringify({
            summary: "One ambiguous suggestion.",
            findings: [],
            patches: [{
              file: "src/repeat.js",
              oldText: "x++",
              newText: "x += 1",
              explanation: "The match is not unique."
            }]
          })
        };
      }
    },
    userId: "user-1",
    requestId: "request-2",
    signal: new AbortController().signal
  });

  assert.equal(audited.summary.changed, 0);
  assert.equal(audited.files[0].buffer.toString("utf8"), "x++; x++;\n");
  assert.match(audited.report, /Source text was ambiguous/);
});

test("invalid AI output fails instead of producing a success-shaped project archive", async () => {
  await assert.rejects(auditProjectFiles({
    files: [{ path: "src/app.js", buffer: Buffer.from("const x = 1;") }],
    service: { async generate() { return { text: "not JSON" }; } },
    userId: "user-1",
    requestId: "request-3",
    signal: new AbortController().signal
  }), { code: "INVALID_PROJECT_AUDIT_RESPONSE" });
});

test("ZIP round trips preserve explicitly empty folders", async () => {
  const { ZipFile } = await import("yazl");
  const source = new ZipFile();
  source.addEmptyDirectory("empty-folder");
  source.addBuffer(Buffer.from("const x = 1;"), "src/app.js");
  source.end();
  const sourceChunks = [];
  for await (const chunk of source.outputStream) sourceChunks.push(chunk);
  const entries = await readProjectArchive(Buffer.concat(sourceChunks));

  assert.ok(entries.some((entry) => entry.path === "empty-folder/" && entry.isDirectory));
  const roundTrip = await readProjectArchive(await writeProjectArchive(entries, "coverage report"));
  assert.ok(roundTrip.some((entry) => entry.path === "empty-folder/" && entry.isDirectory));
});

test("ZIP writer rejects traversal and file/directory path conflicts", async () => {
  await assert.rejects(
    writeProjectArchive([{ path: "../outside.js", buffer: Buffer.from("unsafe") }], "report"),
    { code: "INVALID_PROJECT_ARCHIVE" }
  );
  await assert.rejects(
    writeProjectArchive([
      { path: "same", buffer: Buffer.from("file") },
      { path: "same/child.js", buffer: Buffer.from("child") }
    ], "report"),
    { code: "INVALID_PROJECT_ARCHIVE" }
  );
});
