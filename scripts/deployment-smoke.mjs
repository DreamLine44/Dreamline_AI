const rawBaseUrl = process.argv[2]?.replace(/\/+$/, "");
const expectedOrigin = process.argv[3]?.replace(/\/+$/, "");
if (!rawBaseUrl) {
  console.error("Usage: npm run smoke:deployment -- https://your-railway-domain [https://your-vercel-domain]");
  process.exit(2);
}
const baseUrl = rawBaseUrl.replace(/\/api\/v1$/i, "");
const apiBaseUrl = `${baseUrl}/api/v1`;

let failed = false;
for (const path of ["/health", "/health/ready"]) {
  try {
    const response = await fetch(`${apiBaseUrl}${path}`, {
      signal: AbortSignal.timeout(15_000),
      ...(expectedOrigin ? { headers: { Origin: expectedOrigin } } : {})
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      failed = true;
      console.error(`FAIL ${path}: HTTP ${response.status}`);
    } else if (expectedOrigin && response.headers.get("access-control-allow-origin") !== expectedOrigin) {
      failed = true;
      console.error(`FAIL ${path}: CORS did not allow ${expectedOrigin}`);
    } else {
      console.log(`OK ${path}: ${body.data?.status ?? "healthy"}`);
    }
  } catch (error) {
    failed = true;
    console.error(`FAIL ${path}: ${error.message}`);
  }
}

if (expectedOrigin) {
  try {
    const response = await fetch(`${apiBaseUrl}/auth/login`, {
      method: "OPTIONS",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Origin: expectedOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type"
      }
    });
    if (
      response.status !== 204 ||
      response.headers.get("access-control-allow-origin") !== expectedOrigin
    ) {
      failed = true;
      console.error(`FAIL CORS preflight: HTTP ${response.status}`);
    } else {
      console.log(`OK CORS preflight: ${expectedOrigin}`);
    }
  } catch (error) {
    failed = true;
    console.error(`FAIL CORS preflight: ${error.message}`);
  }
}

process.exit(failed ? 1 : 0);
