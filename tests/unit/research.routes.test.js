import "../helpers/setupEnv.js";
import assert from "node:assert/strict";
import express from "express";
import test from "node:test";
import { createResearchRouter } from "../../src/api/routes/research.routes.js";
import { createErrorHandler } from "../../src/core/middleware/errorHandler.js";

class FakeResearchTaskStore {
  tasks = [];
  sequence = 0;

  async findByIdempotencyKey({ userId, idempotencyKey }) {
    return this.tasks.find((task) => task.userId === userId && task.idempotencyKey === idempotencyKey) ?? null;
  }

  async listRecent({ userId, limit, before }) {
    return this.tasks
      .filter((task) => task.userId === userId && (!before || task._id < before))
      .sort((a, b) => b._id.localeCompare(a._id))
      .slice(0, limit)
      .map(({ _id, input, model, status, usageCredits, createdAt, updatedAt }) => ({
        _id, input, model, status, usageCredits, createdAt, updatedAt
      }));
  }

  async create({ userId, idempotencyKey, input, model }) {
    const now = new Date();
    const task = {
      _id: String(++this.sequence).padStart(24, "0"),
      userId,
      idempotencyKey,
      input,
      model,
      status: "submitting",
      providerRequestId: null,
      report: null,
      sources: [],
      usageCredits: null,
      errorCode: null,
      createdAt: now,
      updatedAt: now
    };
    this.tasks.push(task);
    return task;
  }

  async findOwned({ userId, taskId }) {
    return this.tasks.find((task) => task.userId === userId && task._id === taskId) ?? null;
  }

  async update({ userId, taskId, changes }) {
    const task = await this.findOwned({ userId, taskId });
    if (!task) return null;
    Object.assign(task, changes, { updatedAt: new Date() });
    return task;
  }

  async updateProgress({ userId, taskId, changes }) {
    const task = await this.findOwned({ userId, taskId });
    if (!task || !["pending", "in_progress"].includes(task.status)) return null;
    Object.assign(task, changes, { updatedAt: new Date() });
    return task;
  }
}

async function withServer({ store = new FakeResearchTaskStore(), service, userId = "user-1" }, run) {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/research", createResearchRouter({
    authenticate(req, res, next) {
      req.auth = { userId: req.headers["x-user-id"] ?? userId };
      next();
    },
    resolveService: () => service,
    resolveTaskStore: () => store
  }));
  app.use(createErrorHandler({ isProduction: true }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/research`;

  try {
    await run({ baseUrl, store });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = (url, body, idempotencyKey = "request-key-0001") => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey },
  body: JSON.stringify(body)
});

test("research status exposes only feature availability", async () => {
  const service = {
    configured: true,
    providerName: "Tavily Search",
    providerStatuses: [
      { id: "tavily", name: "Tavily Search", configured: true },
      { id: "exa", name: "Exa", configured: false },
      { id: "duckduckgo", name: "DuckDuckGo (keyless)", configured: true }
    ],
    semanticSearchProvider: "exa",
    websiteExtractionConfigured: true,
    websiteExtractionProvider: { id: "firecrawl" },
    websiteExtractionStatuses: [
      { id: "firecrawl", name: "Firecrawl", configured: true },
      { id: "jina", name: "Jina Reader", configured: true }
    ],
    deepResearchConfigured: true,
    deepResearchProvider: { id: "tavily" },
    deepResearchProviderStatuses: [
      { id: "tavily", name: "Tavily Research", type: "deep", configured: true },
      { id: "exa", name: "Exa", type: "search", configured: true }
    ]
  };
  await withServer({ store: new FakeResearchTaskStore(), service }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/status`);

    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, {
      enabled: true,
      websiteExtractionEnabled: true,
      deepResearchEnabled: true
    });
  });
});

test("website extraction is authenticated, bounded to URL input, and hides provider details", async () => {
  let receivedUrl;
  let receivedSignal;
  const service = {
    websiteExtractionConfigured: true,
    websiteExtractionProvider: { id: "firecrawl" },
    async extractWebsite(url, { signal }) {
      receivedUrl = url;
      receivedSignal = signal;
      return {
        provider: "firecrawl",
        source: { url: "https://example.com/article", title: "Article", description: null },
        content: "Extracted text",
        truncated: false,
        extractedAt: "2025-01-01T00:00:00.000Z",
        trustNotice: "Untrusted website content."
      };
    }
  };
  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/extract`, { url: "https://example.com/article" });
    assert.equal(response.status, 200);
    assert.equal(receivedUrl, "https://example.com/article");
    assert.ok(receivedSignal instanceof AbortSignal);
    assert.equal(receivedSignal.aborted, false);
    const data = (await response.json()).data;
    assert.equal("provider" in data, false);

    const unknownField = await post(`${baseUrl}/extract`, { url: "https://example.com", html: true });
    assert.equal(unknownField.status, 400);
    assert.equal((await unknownField.json()).error.code, "INVALID_WEBSITE_EXTRACTION_INPUT");

    const oversizedUrl = await post(`${baseUrl}/extract`, { url: `https://${"a".repeat(2050)}` });
    assert.equal(oversizedUrl.status, 400);
    assert.equal((await oversizedUrl.json()).error.code, "INVALID_WEBSITE_EXTRACTION_INPUT");
  });
});

test("live place research uses keyless search without provider diagnostics", async () => {
  const service = {
    configured: true,
    providerStatuses: [{ id: "duckduckgo", configured: true }, { id: "exa", configured: true }],
    async webSearch(query, { signal, providerId }) {
      assert.equal(query, "pharmacies near Kotu");
      assert.ok(signal instanceof AbortSignal);
      assert.equal(providerId, "duckduckgo");
      return {
        provider: "duckduckgo",
        sources: [{
          title: "Kotu pharmacy listing",
          url: "https://example.com/kotu-pharmacy",
          content: "Search snippet for a business near Kotu."
        }]
      };
    }
  };

  await withServer({ store: new FakeResearchTaskStore(), service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/places`, { query: "  pharmacies near Kotu  " });
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    assert.equal(data.query, "pharmacies near Kotu");
    assert.equal(data.partial, false);
    assert.equal("providers" in data, false);
    assert.deepEqual(data.pageReads, { attempted: 0, succeeded: 0 });
    assert.equal("provider" in data.sources[0], false);
    assert.match(data.sources[0].content, /near Kotu/);
    assert.ok(Number.isFinite(Date.parse(data.searchedAt)));
  });
});

test("live place research reads search-result pages with Jina rather than paid extraction providers", async () => {
  const service = {
    configured: true,
    providerStatuses: [{ id: "duckduckgo", configured: true }],
    websiteExtractionProvider: { id: "firecrawl" },
    websiteExtractionStatuses: [
      { id: "firecrawl", name: "Firecrawl", configured: true },
      { id: "jina", name: "Jina Reader", configured: true }
    ],
    async webSearch(_query, { providerId }) {
      assert.equal(providerId, "duckduckgo");
      return {
        provider: "duckduckgo",
        sources: [
          {
            title: "New clinic listing",
            url: "https://example.com/new-clinic#locations",
            content: "Search snippet."
          },
          {
            title: "Another clinic listing",
            url: "https://example.com/another-clinic",
            content: "Fallback snippet."
          }
        ]
      };
    },
    async extractWebsite(url, { signal, providerId }) {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(providerId, "jina");
      if (url === "https://example.com/another-clinic") throw new Error("Extraction unavailable.");
      assert.equal(url, "https://example.com/new-clinic");
      return {
        source: { title: "New clinic, officially listed" },
        content: "Official source page with its current address and opening details.",
        extractedAt: "2025-02-02T00:00:00.000Z"
      };
    }
  };

  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/places`, { query: "new clinics near Kotu", readPages: true });
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    assert.deepEqual(data.pageReads, { attempted: 2, succeeded: 1 });
    assert.equal("provider" in data.sources[0], false);
    assert.equal(data.sources[0].pageRead, true);
    assert.equal(data.sources[0].title, "New clinic, officially listed");
    assert.equal(data.sources[0].extractedAt, "2025-02-02T00:00:00.000Z");
    assert.match(data.sources[0].content, /current address/);
    assert.equal(data.sources[1].pageRead, undefined);
    assert.equal(data.sources[1].content, "Fallback snippet.");
  });
});

test("live place research does not use a paid extractor when Jina is unavailable", async () => {
  let extractionCalls = 0;
  const service = {
    configured: true,
    providerStatuses: [{ id: "duckduckgo", configured: true }],
    websiteExtractionProvider: { id: "firecrawl" },
    websiteExtractionStatuses: [{ id: "firecrawl", configured: true }, { id: "jina", configured: false }],
    async webSearch() {
      return {
        sources: [{
          title: "Local listing",
          url: "https://example.com/local-listing",
          content: "Search snippet."
        }]
      };
    },
    async extractWebsite() {
      extractionCalls++;
      return { content: "Must not use a paid extraction provider." };
    }
  };

  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/places`, { query: "local listing", readPages: true });
    assert.equal(response.status, 200);
    const data = (await response.json()).data;
    assert.deepEqual(data.pageReads, { attempted: 0, succeeded: 0 });
    assert.equal(data.sources[0].pageRead, undefined);
  });
  assert.equal(extractionCalls, 0);
});

test("live place research validates search requests and rejects unknown fields", async () => {
  await withServer({
    store: new FakeResearchTaskStore(),
    service: {
      configured: true,
      providerStatuses: [{ id: "duckduckgo", configured: true }],
      async webSearch() { assert.fail("Invalid requests must not search."); }
    }
  }, async ({ baseUrl }) => {
    for (const body of [
      { query: "" },
      { query: "a".repeat(501) },
      { query: "Banjul", latitude: 13.45 },
      { query: "Banjul", readPages: "yes" }
    ]) {
      const response = await post(`${baseUrl}/places`, body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "INVALID_PLACE_RESEARCH_INPUT");
    }
  });
});

test("job search fans out to configured providers and returns partial results with explicit gaps", async () => {
  const calls = [];
  const service = {
    providerStatuses: [
      { id: "tavily", name: "Tavily Search", configured: true },
      { id: "exa", name: "Exa", configured: true },
      { id: "duckduckgo", name: "DuckDuckGo (keyless)", configured: false }
    ],
    async webSearch(query, { signal, providerId }) {
      calls.push({ query, providerId, signal });
      if (providerId === "exa") {
        const error = new Error("provider unavailable");
        error.code = "EXA_TEMPORARY_FAILURE";
        throw error;
      }
      return {
        provider: providerId,
        query,
        sources: [{
          title: "Customer support role",
          url: "https://jobs.example/support",
          content: "Employer: Example Co. Apply now. Contact jobs@example.com."
        }]
      };
    }
  };

  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/jobs`, { role: "Customer support", location: "Europe" });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ query }) => query.includes('"Europe"')));
    assert.ok(calls.every(({ query }) => query.includes('"Customer support"')));
    assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal));
    assert.equal(data.opportunities.length, 1);
    assert.equal(data.opportunities[0].recruitingStatus, "open_claimed");
    assert.equal(data.opportunities[0].contacts.emails[0], "jobs@example.com");
    assert.equal("providers" in data, false);
    assert.equal("provider" in data.opportunities[0].source, false);
    assert.match(data.notice, /not verified job offers/);
  });
});

test("job search reads a bounded number of public pages for deeper contact and deadline details", async () => {
  const reads = [];
  const service = {
    providerStatuses: [{ id: "tavily", name: "Tavily Search", configured: true }],
    websiteExtractionStatuses: [
      { id: "firecrawl", name: "Firecrawl", configured: true },
      { id: "jina", name: "Jina Reader", configured: true }
    ],
    websiteExtractionProvider: { id: "firecrawl" },
    async webSearch() {
      return {
        sources: Array.from({ length: 5 }, (_, index) => ({
          title: `Operations assistant ${index + 1}`,
          url: `https://jobs.example/operations-${index + 1}`,
          content: "Operations assistant role in Europe."
        }))
      };
    },
    async extractWebsite(url, options) {
      reads.push({ url, options });
      return {
        provider: "firecrawl",
        source: { url, title: "Operations assistant at Example Group" },
        content: "Employer: Example Group. Location: Europe. Applications open. Deadline: 30 July 2099. Contact hiring@example.com."
      };
    }
  };

  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/jobs`, { role: "operations assistant", location: "Europe" });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(reads.length, 3);
    assert.equal(reads[0].options.providerId, "firecrawl");
    assert.equal(data.pageReads.attempted, 3);
    assert.equal(data.pageReads.succeeded, 3);
    assert.equal("provider" in data.pageReads, false);
    assert.equal(data.opportunities[0].source.pageRead, true);
    assert.equal(data.opportunities[0].deadline, "30 July 2099");
    assert.deepEqual(data.opportunities[0].contacts.emails, ["hiring@example.com"]);
    assert.equal(data.opportunities[3].source.pageRead, false);
  });
});

test("job search validates scope and reports missing live search configuration", async () => {
  await withServer({ service: { providerStatuses: [], async webSearch() {} } }, async ({ baseUrl }) => {
    const invalid = await post(`${baseUrl}/jobs`, { role: "nurse", location: "The Gambia", extra: true });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "INVALID_JOB_SEARCH_INPUT");

    const unavailable = await post(`${baseUrl}/jobs`, { role: "nurse", location: "The Gambia" });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error.code, "JOB_SEARCH_UNAVAILABLE");
  });
});

test("job search fails explicitly when every configured provider fails", async () => {
  const service = {
    providerStatuses: [{ id: "tavily", name: "Tavily Search", configured: true }],
    async webSearch() {
      const error = new Error("provider unavailable");
      error.code = "TAVILY_TEMPORARY_FAILURE";
      throw error;
    }
  };

  await withServer({ service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/jobs`, { role: "nurse", location: "The Gambia" });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error.code, "JOB_SEARCH_FAILED");
    assert.equal(body.error.message, "Live job search could not return results. Please try again later.");
  });
});

test("research task route creates an idempotent task and returns the completed result", async () => {
  const store = new FakeResearchTaskStore();
  let createCount = 0;
  let pollCount = 0;
  const service = {
    configured: true,
    providerName: "Tavily Search",
    deepResearchConfigured: true,
    deepResearchProvider: { id: "tavily" },
    async startDeepResearch(input, options) {
      createCount += 1;
      assert.equal(input, "compare two options");
      assert.equal(options.model, "mini");
      return { requestId: "provider-task-1", status: "pending" };
    },
    async getDeepResearchTask(requestId) {
      assert.equal(requestId, "provider-task-1");
      pollCount += 1;
      if (pollCount === 1) return { status: "in_progress" };
      return {
        status: "completed",
        report: "A cited report.",
        sources: [{
          title: "Source",
          url: "https://example.com/report",
          domain: "example.com"
        }]
      };
    }
  };

  await withServer({ store, service }, async ({ baseUrl }) => {
    const first = await post(`${baseUrl}/tasks`, { input: " compare two options " });
    assert.equal(first.status, 202);
    const created = (await first.json()).data;
    assert.equal(created.status, "pending");
    assert.equal(created.depth, "standard");
    assert.equal(createCount, 1);

    const duplicate = await post(`${baseUrl}/tasks`, { input: "compare two options" });
    assert.equal(duplicate.status, 202);
    assert.equal((await duplicate.json()).data.id, created.id);
    assert.equal(createCount, 1);

    const inProgress = await fetch(`${baseUrl}/tasks/${created.id}`);
    assert.equal(inProgress.status, 202);
    assert.equal((await inProgress.json()).data.status, "in_progress");

    const completed = await fetch(`${baseUrl}/tasks/${created.id}`);
    assert.equal(completed.status, 200);
    assert.deepEqual((await completed.json()).data, {
      id: created.id,
      input: "compare two options",
      depth: "standard",
      status: "completed",
      createdAt: created.createdAt,
      updatedAt: (await store.findOwned({ userId: "user-1", taskId: created.id })).updatedAt.toISOString(),
      report: "A cited report.",
      sources: [{
        title: "Source",
        url: "https://example.com/report",
        domain: "example.com"
      }]
    });
  });
});

test("search-only Deep Research returns the report and sources without provider diagnostics", async () => {
  const store = new FakeResearchTaskStore();
  const service = {
    deepResearchConfigured: true,
    async startDeepResearch() {
      return {
        requestId: null,
        status: "completed",
        providerId: "multi_search",
        report: "# Live research findings\n\nThis contains live search snippets.",
        providers: [
          { id: "exa", name: "Exa", status: "searched", resultCount: 1 },
          { id: "duckduckgo", name: "DuckDuckGo (keyless)", status: "failed", resultCount: 0, errorCode: "DUCKDUCKGO_UNAVAILABLE" }
        ],
        sources: [{
          title: "Current source",
          url: "https://example.com/place",
          content: "Transient snippet content.",
          provider: "exa"
        }]
      };
    }
  };

  await withServer({ store, service }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/tasks`, { input: "Research this place" });
    assert.equal(response.status, 202);
    const task = (await response.json()).data;
    assert.equal(task.status, "completed");
    assert.match(task.report, /live search snippets/);
    assert.deepEqual(task.sources, [{
      title: "Current source",
      url: "https://example.com/place",
      domain: "example.com"
    }]);
    assert.equal("providers" in task, false);
    assert.equal(JSON.stringify(task.sources).includes("Transient snippet content"), false);
  });
});

test("polling a pending task reports generic unavailability without provider details", async () => {
  const store = new FakeResearchTaskStore();
  const task = await store.create({
    userId: "user-1",
    idempotencyKey: "request-key-0001",
    input: "compare options",
    model: "mini"
  });
  Object.assign(task, { status: "pending", providerRequestId: "provider-task-1" });

  await withServer({ store, service: undefined }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/tasks/${task._id}`);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(body.error.message, "The service is currently unavailable. Please try again later.");
  });
});

test("starting deep research without service configuration reports generic unavailability", async () => {
  const store = new FakeResearchTaskStore();
  await withServer({ store, service: undefined }, async ({ baseUrl }) => {
    const response = await post(`${baseUrl}/tasks`, { input: "compare options" });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(body.error.message, "The service is currently unavailable. Please try again later.");
  });
});

test("research archive lists only the owner's task summaries with bounded cursor pagination", async () => {
  const store = new FakeResearchTaskStore();
  for (const [userId, input] of [
    ["user-1", "first research"],
    ["user-1", "second research"],
    ["user-2", "private research"],
    ["user-1", "third research"]
  ]) {
    await store.create({ userId, idempotencyKey: `request-key-${store.sequence}`, input, model: "mini" });
  }
  const firstTask = store.tasks[0];
  firstTask.status = "completed";
  firstTask.report = "Private report body";
  firstTask.sources = [{ title: "Private source", url: "https://example.com" }];
  firstTask.usageCredits = 7;

  await withServer({ store, service: {} }, async ({ baseUrl }) => {
    const firstPage = await fetch(`${baseUrl}/tasks?limit=2`);
    assert.equal(firstPage.status, 200);
    const firstData = (await firstPage.json()).data;
    assert.deepEqual(firstData.tasks.map((task) => task.input), ["third research", "second research"]);
    assert.equal(firstData.tasks.some((task) => "report" in task || "sources" in task), false);
    assert.ok(firstData.nextBefore);

    const secondPage = await fetch(`${baseUrl}/tasks?limit=2&before=${firstData.nextBefore}`);
    assert.equal(secondPage.status, 200);
    const secondData = (await secondPage.json()).data;
    assert.deepEqual(secondData.tasks.map((task) => task.input), ["first research"]);
    assert.equal("usageCredits" in secondData.tasks[0], false);
    assert.equal(secondData.nextBefore, null);
    assert.equal(JSON.stringify([firstData, secondData]).includes("private research"), false);
  });
});

test("research archive rejects invalid cursors, limits and unknown query fields", async () => {
  await withServer({ store: new FakeResearchTaskStore(), service: {} }, async ({ baseUrl }) => {
    for (const query of ["limit=0", "limit=51", "limit=1.5", "before=invalid", "unexpected=true"]) {
      const response = await fetch(`${baseUrl}/tasks?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal((await response.json()).error.code, "INVALID_RESEARCH_LIST_QUERY", query);
    }
  });
});

test("research tasks reject idempotency-key reuse with different input and malformed requests", async () => {
  const store = new FakeResearchTaskStore();
  const service = {
    configured: true,
    deepResearchConfigured: true,
    async startDeepResearch(input) { return { requestId: input, status: "pending" }; },
    async getDeepResearchTask() { return { status: "pending" }; }
  };

  await withServer({ store, service }, async ({ baseUrl }) => {
    assert.equal((await post(`${baseUrl}/tasks`, { input: "first" })).status, 202);
    const conflict = await post(`${baseUrl}/tasks`, { input: "different" });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, "IDEMPOTENCY_KEY_REUSED");
  });

  await withServer({ store: new FakeResearchTaskStore(), service }, async ({ baseUrl }) => {
    const noKey = await post(`${baseUrl}/tasks`, { input: "valid" }, "");
    assert.equal(noKey.status, 400);
    assert.equal((await noKey.json()).error.code, "INVALID_IDEMPOTENCY_KEY");

    const invalidDepth = await post(`${baseUrl}/tasks`, { input: "valid", depth: "automatic" }, "request-key-0002");
    assert.equal(invalidDepth.status, 400);
    assert.equal((await invalidDepth.json()).error.code, "INVALID_RESEARCH_DEPTH");
  });
});

test("advanced research requires high-cost confirmation", async () => {
  const store = new FakeResearchTaskStore();
  let selectedModel;
  const service = {
    deepResearchConfigured: true,
    async startDeepResearch(_input, { model }) {
      selectedModel = model;
      return { requestId: "provider-pro-task", status: "pending" };
    }
  };

  await withServer({ store, service }, async ({ baseUrl }) => {
    const unconfirmed = await post(`${baseUrl}/tasks`, { input: "compare options", depth: "advanced" }, "request-key-pro-01");
    assert.equal(unconfirmed.status, 400);
    assert.equal((await unconfirmed.json()).error.code, "RESEARCH_COST_CONFIRMATION_REQUIRED");
    assert.equal(store.tasks.length, 0);

    const malformedConfirmation = await post(
      `${baseUrl}/tasks`,
      { input: "compare options", depth: "advanced", confirmHighCost: "true" },
      "request-key-pro-02"
    );
    assert.equal(malformedConfirmation.status, 400);
    assert.equal((await malformedConfirmation.json()).error.code, "INVALID_RESEARCH_COST_CONFIRMATION");

    const confirmed = await post(
      `${baseUrl}/tasks`,
      { input: "compare options", depth: "advanced", confirmHighCost: true },
      "request-key-pro-03"
    );
    assert.equal(confirmed.status, 202);
    assert.equal(selectedModel, "pro");
  });
});

test("research task status is owner-scoped and hides provider error codes", async () => {
  const store = new FakeResearchTaskStore();
  const service = {
    configured: true,
    deepResearchConfigured: true,
    async startDeepResearch() { return { requestId: "provider-task-1", status: "pending" }; },
    async getDeepResearchTask() { return { status: "failed" }; }
  };

  await withServer({ store, service }, async ({ baseUrl }) => {
    const created = await (await post(`${baseUrl}/tasks`, { input: "research" })).json();
    const taskId = created.data.id;

    const otherOwner = await fetch(`${baseUrl}/tasks/${taskId}`, { headers: { "x-user-id": "user-2" } });
    assert.equal(otherOwner.status, 404);
    assert.equal((await otherOwner.json()).error.code, "RESEARCH_TASK_NOT_FOUND");

    const failed = await fetch(`${baseUrl}/tasks/${taskId}`);
    assert.equal(failed.status, 200);
    assert.deepEqual((await failed.json()).data, {
      id: taskId,
      input: "research",
      depth: "standard",
      status: "failed",
      createdAt: created.data.createdAt,
      updatedAt: (await store.findOwned({ userId: "user-1", taskId })).updatedAt.toISOString()
    });
  });
});
