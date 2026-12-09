import assert from "node:assert/strict";
import test from "node:test";
import { ErrorKind } from "../../src/ai/errors.js";
import { UnoRouterProvider } from "../../src/ai/providers/UnoRouterProvider.js";

const request = { model: "image-model:free", prompt: "A colorful landscape", size: "1024x1024" };

function providerFor(payload) {
  return new UnoRouterProvider({
    apiKey: "test-key",
    baseUrl: "https://unorouter.test/v1",
    fetchImpl: async () => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  });
}

test("UnoRouter image generation rejects non-image bytes even when the response claims PNG", async () => {
  const provider = providerFor({ data: [{ b64_json: Buffer.from("not an image").toString("base64"), format: "png" }] });

  await assert.rejects(provider.generateImage(request), (error) => {
    assert.equal(error.kind, ErrorKind.INVALID_RESPONSE);
    assert.match(error.message, /invalid or oversized generated image/i);
    return true;
  });
});

test("UnoRouter image generation rejects a declared format that disagrees with image bytes", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  const provider = providerFor({ data: [{ b64_json: png, format: "jpeg" }] });

  await assert.rejects(provider.generateImage(request), (error) => {
    assert.equal(error.kind, ErrorKind.INVALID_RESPONSE);
    return true;
  });
});

test("UnoRouter maps discovered model IDs but rejects a tier suffix without a model name", () => {
  const provider = providerFor({});

  assert.equal(provider.mapModel({ id: ":free" }), null);
  assert.equal(provider.mapModel({ id: "deepseek-v4-flash:free" })?.id, "deepseek-v4-flash:free");
});
