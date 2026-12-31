const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function loadAdapter(fetchImpl) {
  const window = {};
  vm.runInNewContext(fs.readFileSync("../client/author-api.js", "utf8"), {
    window, fetch: fetchImpl, AbortController, setTimeout, clearTimeout, URLSearchParams, JSON, encodeURIComponent,
  });
  return window.DiadaAuthorApi;
}
function response(payload, status = 200) {
  return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(payload) };
}

test("author list encodes filters and uses cookie session mode", async () => {
  let request;
  const api = loadAdapter(async (url, options) => {
    request = { url, options };
    return response({ items: [], count: 0 });
  });
  await api.list("https://api.example/", "cookie", { status: "draft", q: "lost city", limit: 25 });
  assert.equal(request.url, "https://api.example/api/author/lore?status=draft&q=lost+city&limit=25");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.credentials, "include");
  assert.equal(request.options.headers["X-Diada-Session"], "cookie");
  assert.equal(request.options.headers.Authorization, undefined);
});

test("author mutations use Bearer session when supplied and URL-encode IDs", async () => {
  let request;
  const api = loadAdapter(async (url, options) => {
    request = { url, options };
    return response({ ok: true });
  });
  await api.update("https://api.example", "token-123", "lore/id", { title: "Edited" });
  assert.equal(request.url, "https://api.example/api/author/lore/lore%2Fid");
  assert.equal(request.options.method, "PATCH");
  assert.equal(request.options.headers.Authorization, "Bearer token-123");
  assert.equal(JSON.parse(request.options.body).title, "Edited");
});

test("publish, unpublish, versions and restore map to the API contract", async () => {
  const calls = [];
  const api = loadAdapter(async (url, options) => {
    calls.push({ url, options });
    return response({ ok: true });
  });
  await api.publish("https://api.example", "cookie", "entry-1");
  await api.unpublish("https://api.example", "cookie", "entry-1");
  await api.versions("https://api.example", "cookie", "entry-1");
  await api.restore("https://api.example", "cookie", "entry-1", "version-2");
  assert.deepEqual(calls.map(x => x.url), [
    "https://api.example/api/author/lore/entry-1/publish",
    "https://api.example/api/author/lore/entry-1/unpublish",
    "https://api.example/api/author/lore/entry-1/versions",
    "https://api.example/api/author/lore/entry-1/restore/version-2",
  ]);
  assert.deepEqual(calls.map(x => x.options.method), ["POST", "POST", "GET", "POST"]);
});

test("author adapter preserves API error status and code", async () => {
  const api = loadAdapter(async () => response({ error: "forbidden" }, 403));
  await assert.rejects(api.list("https://api.example", "cookie"), error => error.status === 403 && error.code === "forbidden");
});
