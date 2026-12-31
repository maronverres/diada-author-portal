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

test("relation list/add/delete use role-gated relation routes and encode IDs", async () => {
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({url, options});
    return new Response(JSON.stringify({items:[],ok:true}), {status:200,headers:{"content-type":"application/json"}});
  };
  await api.relations("https://api.test","cookie","lore/entry");
  await api.addRelation("https://api.test","bearer","entry-1",{to_entry_id:"entry-2",relation_type:"related"});
  await api.deleteRelation("https://api.test","cookie","rel/id");
  assert.equal(calls[0].url,"https://api.test/api/author/lore/lore%2Fentry/relations");
  assert.equal(calls[0].options.method,"GET");
  assert.equal(calls[1].url,"https://api.test/api/author/lore/entry-1/relations");
  assert.equal(calls[1].options.method,"POST");
  assert.equal(calls[1].options.headers.Authorization,"Bearer bearer");
  assert.equal(calls[2].url,"https://api.test/api/author/relations/rel%2Fid");
  assert.equal(calls[2].options.method,"DELETE");
});
