import assert from "node:assert/strict";

const apiBase = (process.env.DIADA_STAGING_API_BASE || "").replace(/\/+$/, "");
const siteOrigin = process.env.DIADA_STAGING_ORIGIN || "";

assert(apiBase, "Set DIADA_STAGING_API_BASE");
assert(siteOrigin, "Set DIADA_STAGING_ORIGIN");
const api = new URL(apiBase);
const site = new URL(siteOrigin);
assert.equal(api.protocol, "https:", "Staging API must use HTTPS");
assert.equal(site.protocol, "https:", "Staging site must use HTTPS");
assert(
  api.hostname.includes("staging") || api.hostname.endsWith(".workers.dev"),
  "Refusing smoke test against a host that doesn't look like staging",
);

async function call(path, options = {}) {
  const response = await fetch(apiBase + path, { redirect: "error", ...options });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* health/lore should be JSON below */ }
  return { response, body, text };
}

const health = await call("/api/health");
assert.equal(health.response.status, 200, "Health endpoint must return 200");
assert.equal(health.body?.ok, true, "Health payload must include ok=true");

const lore = await call("/api/lore?limit=5");
assert.equal(lore.response.status, 200, "Public lore endpoint must return 200");
assert(Array.isArray(lore.body?.items), "Public lore payload must contain items[]");
for (const item of lore.body.items) {
  assert.equal(item.canon_status, "canon", "Public API returned non-canon content");
  assert.notEqual(item.visibility, "private", "Public API returned private lore");
}

const me = await call("/api/auth/me");
assert.equal(me.response.status, 401, "Unauthenticated /me must return 401");

const author = await call("/api/author/lore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "Smoke test", slug: "smoke-test", body_markdown: "not created" }),
});
assert.equal(author.response.status, 401, "Unauthenticated author endpoint must return 401");

const preflight = await call("/api/auth/login", {
  method: "OPTIONS",
  headers: {
    origin: siteOrigin,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type,x-diada-session",
  },
});
assert.equal(preflight.response.status, 204, "CORS preflight should return 204");
assert.equal(preflight.response.headers.get("access-control-allow-origin"), siteOrigin);
assert.equal(preflight.response.headers.get("access-control-allow-credentials"), "true");
assert((preflight.response.headers.get("access-control-allow-headers") || "").toLowerCase().includes("x-diada-session"));

const csrf = await call("/api/account/preferences", {
  method: "PATCH",
  headers: {
    cookie: "diada_session=smoke_test_invalid_cookie",
    origin: "https://invalid-origin.example",
    "x-diada-session": "cookie",
    "content-type": "application/json",
  },
  body: JSON.stringify({ theme: "light" }),
});
assert.equal(csrf.response.status, 403, "Cookie state-change with foreign Origin must be rejected");

console.log("Diada staging smoke checks passed:");
console.log("- HTTPS endpoints and health");
console.log("- public lore response shape and visibility");
console.log("- unauthenticated reader/author route protections");
console.log("- exact-origin credentialed CORS preflight");
console.log("- CSRF Origin guard");
