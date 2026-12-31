const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const html = fs.readFileSync("../index.html", "utf8");

test("author workshop controls exist and are grouped inside the account dashboard", () => {
  for (const id of [
    "authorWorkshop", "authorEntries", "authorRefresh", "authorEditor",
    "authorEntryId", "authorSlug", "authorType", "authorTitle",
    "authorSummary", "authorBody", "authorPublish", "authorUnpublish",
    "authorVersions", "authorNew", "authorVersionList", "authorEditorStatus",
  ]) assert.match(html, new RegExp('id="' + id + '"'), "missing #" + id);
  const dashboard = html.indexOf('id="accountDashboard"');
  const workshop = html.indexOf('id="authorWorkshop"');
  const closingScript = html.lastIndexOf("<script>");
  assert(dashboard >= 0 && workshop > dashboard && workshop < closingScript);
  assert.match(html, /id="authorWorkshop"[^>]*class="account-panel hidden"/);
});

test("author workshop is revealed only from server-provided author/master roles", () => {
  assert.match(html, /accountUser\.roles&&\(accountUser\.roles\.indexOf\('author'\)>=0\|\|accountUser\.roles\.indexOf\('master'\)>=0\)/);
  assert.match(html, /accountUser\.roles\.indexOf\('master'\)>=0/);
  assert.match(html, /DiadaAccountApi\.auth\.me\(apiBase,'cookie'\)/);
  assert.doesNotMatch(html, /roles\s*[:=]\s*\[['"]author['"]/);
  assert.doesNotMatch(html, /localStorage\.setItem\([^\n]*role/i);
});

test("draft save, publish, unpublish and restore use server API adapter calls", () => {
  assert.match(html, /DiadaAuthorApi\.create\(apiBase,accountToken,data\)/);
  assert.match(html, /DiadaAuthorApi\.update\(apiBase,accountToken,id,data\)/);
  assert.match(html, /DiadaAuthorApi\.publish\(apiBase,accountToken,id\)/);
  assert.match(html, /DiadaAuthorApi\.unpublish\(apiBase,accountToken,id\)/);
  assert.match(html, /DiadaAuthorApi\.versions\(apiBase,accountToken,id\)/);
  assert.match(html, /DiadaAuthorApi\.restore\(apiBase,accountToken,id,version\.id\)/);
  assert.match(html, /Восстановление всегда возвращает материал в приватный режим/);
});

test("entry editor uses text inputs and textarea rather than injecting returned HTML", () => {
  assert.match(html, /authorTitle[^>]*maxlength="250"/);
  assert.match(html, /authorSummary[^>]*maxlength="1000"/);
  assert.match(html, /authorBody[^>]*maxlength="100000"/);
  assert.match(html, /button\.textContent=\(item\.title\|\|item\.slug\)/);
  assert.match(html, /authorList\.replaceChildren\(ul\)/);
});

test("draft preview uses textContent and never injects Markdown as HTML", () => {
  assert.match(html, /id="authorPreview"/);
  assert.match(html, /id="authorPreviewPane"[^>]*class="author-preview hidden"/);
  assert.match(html, /pane\.textContent=.*authorBody/);
  assert.doesNotMatch(html, /authorPreviewPane\.innerHTML/);
});

test("relation editor loads and creates/removes relations through the author adapter", () => {
  for (const id of ["authorRelationTarget","authorRelationType","authorRelationDescription","authorRelationAdd","authorRelationList"])
    assert.match(html, new RegExp('id="' + id + '"'));
  assert.match(html, /DiadaAuthorApi\.relations\(apiBase,accountToken,entryId\)/);
  assert.match(html, /DiadaAuthorApi\.addRelation\(apiBase,accountToken,id/);
  assert.match(html, /DiadaAuthorApi\.deleteRelation\(apiBase,accountToken,item\.id\)/);
  assert.match(html, /item\.direction==='incoming'\?'Входящая · от ':'Исходящая · к '/);
  assert.match(html, /item\.direction==='incoming'[\s\S]*item\.linked_title[\s\S]*item\.relation_type[\s\S]*item\.linked_entry_id/);
  assert.match(html, /item\.linked_entry_id/);
});

test("relation target selector is populated from author entries without manual ID entry", () => {
  assert.match(html, /<select id="authorRelationTarget">/);
  assert.match(html, /relationSelect\.replaceChildren\(new Option/);
  assert.match(html, /items\.forEach\(item=>\{const option=new Option/);
  assert.doesNotMatch(html, /<input id="authorRelationTarget"/);
});
