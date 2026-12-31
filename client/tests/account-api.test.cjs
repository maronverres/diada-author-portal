const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function loadAdapter(fetchImpl) {
  const window = {};
  vm.runInNewContext(fs.readFileSync("../client/account-api.js", "utf8"), {
    window,
    fetch: fetchImpl,
    AbortController,
    setTimeout,
    clearTimeout,
    JSON,
    encodeURIComponent
  });
  return window.DiadaAccountApi;
}

function response(payload, status = 200) {
  return { status, ok: status >= 200 && status < 300, json: async () => payload };
}

test("login posts credentials and never stores token", async () => {
  let request;
  const api = loadAdapter(async (url, options) => {
    request = { url, options };
    return response({ token_type: "Cookie", user: { id: "reader-1" } });
  });
  const result = await api.auth.login("https://api.example/", { email: "r@example.com", password: "pass" });
  assert.equal(request.url, "https://api.example/api/auth/login");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.credentials, "include");
  assert.equal(request.options.headers["X-Diada-Session"], "cookie");
  assert.equal(request.options.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(request.options.body), { email: "r@example.com", password: "pass" });
  assert.equal(result.token_type, "Cookie");
  assert.equal("localStorage" in api, false);
});

test("account requests use cookie session and encode entry id", async () => {
  let request;
  const api = loadAdapter(async (url, options) => {
    request = { url, options };
    return response({ ok: true });
  });
  await api.account.saveProgress("https://api.example", "cookie", "lore/one", { progress: 0.5 });
  assert.equal(request.url, "https://api.example/api/account/reading-progress/lore%2Fone");
  assert.equal(request.options.method, "PUT");
  assert.equal(request.options.headers["X-Diada-Session"], "cookie");
  assert.equal(request.options.headers.Authorization, undefined);
  assert.equal(request.options.credentials, "include");
  assert.deepEqual(JSON.parse(request.options.body), { progress: 0.5 });
});

test("preference updates use PATCH and JSON content type", async () => {
  let request;
  const api = loadAdapter(async (url, options) => {
    request = { url, options };
    return response({ ok: true, preferences: { theme: "light" } });
  });
  await api.account.updatePreferences("https://api.example", "cookie", { theme: "light" });
  assert.equal(request.options.method, "PATCH");
  assert.equal(request.options.headers["Content-Type"], "application/json");
});

test("API errors retain HTTP status and stable code", async () => {
  const api = loadAdapter(async () => response({ error: "unauthorized", message: "Session expired" }, 401));
  await assert.rejects(api.auth.me("https://api.example", "bad-token"), error => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "unauthorized");
    assert.equal(error.message, "Session expired");
    return true;
  });
});

test("login and account adapter use credentialed HttpOnly-cookie mode", async () => {
  const calls = [];
  const api = loadAdapter(async (url, options) => {
    calls.push({ url, options });
    return response({ user: { id: "reader-1" }, token_type: "Cookie" });
  });
  await api.auth.login("https://api.example", { email: "r@example.com", password: "pass" });
  await api.auth.me("https://api.example", "cookie");
  assert.equal(calls[0].options.credentials, "include");
  assert.equal(calls[0].options.headers["X-Diada-Session"], "cookie");
  assert.equal(calls[1].options.headers["X-Diada-Session"], "cookie");
  assert.equal(calls[1].options.headers.Authorization, undefined);
});
