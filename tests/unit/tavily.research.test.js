import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import test from "node:test";
import { TavilyResearchService } from "../../src/research/tavilyResearch.js";

test("Tavily Deep Research creates an asynchronous mini task", async () => {
  let request;
  const service = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({
        request_id: "provider-task-1",
        status: "pending",
        input: "compare two options",
        model: "mini"
      }, { status: 201 });
    }
  });

  const result = await service.createTask(" compare two options ", { model: "mini" });
  assert.equal(request.url, "https://api.tavily.com/research");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(request.options.body), {
    input: "compare two options",
    model: "mini",
    stream: false,
    citation_format: "numbered"
  });
  assert.deepEqual(result, { requestId: "provider-task-1", status: "pending" });
});

test("Tavily Deep Research retrieves status and validates completed reports and citations", async () => {
  const requests = [];
  const service = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return Response.json({
        request_id: "provider-task-1",
        status: "completed",
        content: "# Findings\n\nEvidence-backed report.",
        sources: [
          { title: "Source", url: "https://example.com/report" },
          { title: "Unsafe", url: "http://example.com/report" }
        ],
        usage: { credits: 8 }
      });
    }
  });

  const result = await service.getTask("provider-task-1");
  assert.equal(requests[0].url, "https://api.tavily.com/research/provider-task-1");
  assert.equal(requests[0].options.method, "GET");
  assert.equal(requests[0].options.body, undefined);
  assert.deepEqual(result, {
    status: "completed",
    report: "# Findings\n\nEvidence-backed report.",
    sources: [{ title: "Source", url: "https://example.com/report" }],
    usageCredits: 8
  });
});

test("Tavily Deep Research reports in-progress status without inventing results", async () => {
  const service = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({
      request_id: "provider-task-1",
      status: "in_progress",
      response_time: 2
    }, { status: 202 })
  });

  assert.deepEqual(await service.getTask("provider-task-1"), { status: "in_progress" });
});

test("Tavily Deep Research rejects invalid tasks, inputs, and provider responses", async () => {
  const unconfigured = new TavilyResearchService();
  await assert.rejects(() => unconfigured.createTask("research"), { code: "DEEP_RESEARCH_UNAVAILABLE" });

  const service = new TavilyResearchService({ apiKey: "test-key", fetchImpl: async () => Response.json({ status: "pending" }) });
  await assert.rejects(() => service.createTask(" "), { code: "INVALID_RESEARCH_INPUT" });
  await assert.rejects(() => service.createTask("research", { model: "unknown" }), { code: "INVALID_RESEARCH_MODEL" });
  await assert.rejects(() => service.createTask("research"), { code: "RESEARCH_INVALID_RESPONSE" });
  await assert.rejects(() => service.getTask("../invalid"), { code: "INVALID_RESEARCH_TASK_ID" });
});

test("Tavily Deep Research translates provider quota and transport failures safely", async () => {
  const quota = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async () => new Response(null, { status: 432 })
  });
  await assert.rejects(() => quota.createTask("research"), {
    code: "RESEARCH_QUOTA_EXCEEDED",
    statusCode: 429
  });

  const offline = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async () => { throw new Error("sensitive provider internals"); }
  });
  await assert.rejects(() => offline.createTask("research"), {
    code: "RESEARCH_FAILED",
    statusCode: 502
  });
});

test("Tavily Deep Research rejects malformed task payloads and credential-bearing citations", async () => {
  const malformed = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({ status: "pending" }, { status: 201 })
  });
  await assert.rejects(() => malformed.createTask("research"), {
    code: "RESEARCH_INVALID_RESPONSE",
    statusCode: 502
  });

  const citation = new TavilyResearchService({
    apiKey: "test-key",
    fetchImpl: async () => Response.json({
      request_id: "task-1",
      status: "completed",
      content: "Research report",
      sources: [
        { title: "Credential URL", url: "https://user:password@example.com/private" },
        { title: "Safe URL", url: "https://example.com/public" }
      ]
    })
  });
  assert.deepEqual((await citation.getTask("task-1")).sources, [
    { title: "Safe URL", url: "https://example.com/public" }
  ]);
});
