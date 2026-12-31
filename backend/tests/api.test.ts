import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import worker from "../src/index";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test worker'); } }",
  compatibilityDate: "2026-12-30",
  d1Databases: { DB: "diada-test" },
  r2Buckets: { MEDIA: "diada-media-test" },
});
let DB: D1Database;
let MEDIA: R2Bucket;

async function executeSqlStatements(sql: string) {
  // D1 exec's script parser can mishandle migration text in this Miniflare setup.
  // Run each semicolon-delimited statement separately through the prepared-statement API.
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await DB.prepare(statement).run();
  }
}

async function request(path: string, method = "GET", body?: unknown, token?: string, extraHeaders?: Record<string,string>) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  for (const [name,value] of Object.entries(extraHeaders || {})) headers.set(name,value);
  const req = new Request(`https://diada.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await worker.fetch(req, { DB, MEDIA, APP_ORIGIN: "https://diada.test" });
  return { response, data: await response.json() as any };
}

async function register(email: string) {
  const { response, data } = await request("/api/auth/register", "POST", {
    email, password: "A-secure-test-password-123", display_name: "Test Reader",
  });
  expect(response.status).toBe(200);
  return data.access_token as string;
}

async function seedLore(id: string, visibility = "public", canon = "canon") {
  await DB.prepare(
    "INSERT INTO lore_entries(id,slug,entry_type,title,summary,body_markdown,canon_status,visibility) VALUES(?,?, 'article', ?, 'summary', 'body', ?, ?)"
  ).bind(id, id, `Entry ${id}`, canon, visibility).run();
}

beforeAll(async () => {
  DB = await mf.getD1Database("DB");
  MEDIA = await mf.getR2Bucket("MEDIA");
  const schema = await readFile(new URL("../schema/0001_initial.sql", import.meta.url), "utf8");
  const authLimits = await readFile(new URL("../schema/0002_auth_rate_limits.sql", import.meta.url), "utf8");
  const d1Schema = schema.replace(/^PRAGMA foreign_keys = ON;\s*/m, "");
  await executeSqlStatements(d1Schema);
  await executeSqlStatements(authLimits);
});

beforeEach(async () => {
  const stored = await MEDIA.list();
  if (stored.objects.length) await MEDIA.delete(stored.objects.map((object) => object.key));
  await executeSqlStatements("DELETE FROM audit_log; DELETE FROM media_assets; DELETE FROM entry_versions; DELETE FROM sessions; DELETE FROM favorites; DELETE FROM reading_progress; DELETE FROM reading_history; DELETE FROM user_preferences; DELETE FROM user_credentials; DELETE FROM user_roles; DELETE FROM lore_entries; DELETE FROM users; DELETE FROM auth_rate_limits;");
});

afterAll(async () => {
  await mf.dispose();
});

describe("CORS origin policy", () => {
  it("allows credentials only for the exact configured site origin", async () => {
    const allowed = await worker.fetch(new Request("https://diada.test/api/health", {
      headers: { origin: "https://diada.test" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowed.headers.get("vary")).toBe("Origin");

    const rejected = await worker.fetch(new Request("https://diada.test/api/health", {
      headers: { origin: "https://attacker.example" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
    expect(rejected.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("does not grant a wildcard origin on preflight", async () => {
    const response = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "OPTIONS",
      headers: { origin: "https://attacker.example", "access-control-request-method": "POST" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

describe("Diada reader API", () => {
  it("requires authentication for account endpoints", async () => {
    for (const path of ["/api/account/preferences", "/api/account/favorites", "/api/account/history", "/api/account/reading-progress"]) {
      const { response, data } = await request(path);
      expect(response.status).toBe(401);
      expect(data.error).toBe("unauthorized");
    }
  });

  it("rejects auth requests without JSON content type before rate limiting", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ email: "reader@example.test", password: "A-secure-test-password-123" }),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(415);
      expect(await response.json()).toMatchObject({ error: "unsupported_media_type" });
    }
    const limits = await DB.prepare("SELECT COUNT(*) AS count FROM auth_rate_limits").first<{count:number}>();
    expect(limits?.count).toBe(0);
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM users").first<{count:number}>()).toMatchObject({count:0});
  });

  it("rejects malformed and unexpected auth payloads without creating accounts or sessions", async () => {
    const cases = [
      ["/api/auth/register", "{", "invalid_json"],
      ["/api/auth/register", "[]", "invalid_json"],
      ["/api/auth/register", JSON.stringify({ email: "bad@example.test", password: "A-secure-test-password-123", role: "author" }), "invalid_registration_fields"],
      ["/api/auth/register", JSON.stringify({ email: "master-attempt@example.test", password: "A-secure-test-password-123", role: "master", roles: ["reader", "author", "master"], permissions: ["*"] }), "invalid_registration_fields"],
      ["/api/auth/login", "{", "invalid_json"],
      ["/api/auth/login", "[]", "invalid_json"],
      ["/api/auth/login", JSON.stringify({ email: "bad@example.test", password: "A-secure-test-password-123", role: "author" }), "invalid_login_fields"],
    ] as const;
    for (const [path, body, error] of cases) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error });
    }
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM users").first<{count:number}>()).toMatchObject({count:0});
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{count:number}>()).toMatchObject({count:0});
  });

  it("includes exact-origin credentialed CORS headers on successful bearer auth responses", async () => {
    const headers = { origin: "https://diada.test", "content-type": "application/json" };
    const registerResponse = await worker.fetch(new Request("https://diada.test/api/auth/register", {
      method: "POST", headers,
      body: JSON.stringify({ email: "cors-auth@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(registerResponse.status).toBe(200);
    expect(registerResponse.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(registerResponse.headers.get("access-control-allow-credentials")).toBe("true");
    const loginResponse = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "POST", headers,
      body: JSON.stringify({ email: "cors-auth@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(loginResponse.status).toBe(200);
    expect(loginResponse.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(loginResponse.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("registers reader-only accounts and returns a usable session", async () => {
    const token = await register("reader@example.test");
    const { response, data } = await request("/api/auth/me", "GET", undefined, token);
    expect(response.status).toBe(200);
    expect(data.user.roles).toEqual(["reader"]);
  });

  it("rejects malformed public lore pagination and filter inputs", async () => {
    for (const limit of ["abc", "1.5", "0", "-2"]) {
      const result = await request("/api/lore?limit=" + encodeURIComponent(limit));
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_limit");
    }
    for (const type of ["bad type", "x".repeat(61), "%"]) {
      const result = await request("/api/lore?type=" + encodeURIComponent(type));
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_type");
    }
    const longQuery = await request("/api/lore?q=" + "x".repeat(101));
    expect(longQuery.response.status).toBe(400);
    expect(longQuery.data.error).toBe("invalid_query");
    const capped = await request("/api/lore?limit=500");
    expect(capped.response.status).toBe(200);
    expect((await request("/api/lore?type=article&q=valid")).response.status).toBe(200);
  });

  it("does not expose private, draft, or deleted lore to public endpoints", async () => {
    await seedLore("public-entry");
    await seedLore("private-entry", "private", "canon");
    await seedLore("draft-entry", "public", "draft");
    await DB.prepare("UPDATE lore_entries SET deleted_at=CURRENT_TIMESTAMP WHERE id='public-entry'").run();
    const { data } = await request("/api/lore");
    expect(data.items.map((x: any) => x.id)).toEqual([]);
    for (const id of ["private-entry", "draft-entry", "public-entry"]) {
      const detail = await request(`/api/lore/${id}`);
      expect(detail.response.status).toBe(404);
    }
  });

  it("keeps favorites isolated between reader accounts and makes add/remove idempotent", async () => {
    const alice = await register("alice@example.test");
    const bob = await register("bob@example.test");
    await seedLore("fav-entry");
    expect((await request("/api/account/favorites/fav-entry", "PUT", {}, alice)).response.status).toBe(200);
    await request("/api/account/favorites/fav-entry", "PUT", {}, alice);
    expect((await request("/api/account/favorites", "GET", undefined, alice)).data.count).toBe(1);
    expect((await request("/api/account/favorites", "GET", undefined, bob)).data.count).toBe(0);
    await request("/api/account/favorites/fav-entry", "DELETE", undefined, alice);
    expect((await request("/api/account/favorites", "GET", undefined, alice)).data.count).toBe(0);
  });

  it("rejects unknown preference fields without applying partial updates", async () => {
    const token = await register("prefs-fields@example.test");
    const { response, data } = await request("/api/account/preferences", "PATCH", { theme: "light", admin: true }, token);
    expect(response.status).toBe(400);
    expect(data.error).toBe("invalid_preference_fields");
    const current = await request("/api/account/preferences", "GET", undefined, token);
    expect(current.data.preferences.theme).toBe("dark");
  });

  it("bounds and strictly validates reader account request bodies", async () => {
    const token = await register("account-body-validation@example.test");
    const unknownPreference = await request("/api/account/preferences", "PATCH", { theme: "light", admin: true }, token);
    expect(unknownPreference.response.status).toBe(400);
    const wrongPreferenceType = await request("/api/account/preferences", "PATCH", { font_size: "120" }, token);
    expect(wrongPreferenceType.response.status).toBe(400);
    await seedLore("bounded-progress-entry");
    const unknownProgress = await request("/api/account/reading-progress/bounded-progress-entry", "PUT", { progress: 0.5, admin: true }, token);
    expect(unknownProgress.response.status).toBe(400);
    expect(unknownProgress.data.error).toBe("invalid_progress_fields");

    for (const [path, method, body] of [
      ["/api/account/preferences", "PATCH", { theme: "light" }],
      ["/api/account/reading-progress/bounded-progress-entry", "PUT", { progress: 0.5 }],
    ] as const) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(body).padEnd(16 * 1024 + 1, " "),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: "request_too_large" });
    }
    expect((await request("/api/account/preferences", "GET", undefined, token)).data.preferences.theme).toBe("dark");
    expect((await request("/api/account/reading-progress", "GET", undefined, token)).data.count).toBe(0);
  });

  it("validates reading progress and only saves the authenticated user's data", async () => {
    const alice = await register("progress@example.test");
    const bob = await register("other-progress@example.test");
    await seedLore("progress-entry");
    expect((await request("/api/account/reading-progress/progress-entry", "PUT", { progress: 1.5 }, alice)).response.status).toBe(400);
    expect((await request("/api/account/reading-progress/progress-entry", "PUT", { progress: 0.6, last_position: "chapter-2" }, alice)).response.status).toBe(200);
    expect((await request("/api/account/reading-progress", "GET", undefined, alice)).data.count).toBe(1);
    expect((await request("/api/account/reading-progress", "GET", undefined, bob)).data.count).toBe(0);
  });

  it("limits reading history to the latest 30 unique entries", async () => {
    const token = await register("history@example.test");
    for (let i = 1; i <= 31; i++) {
      const entryId = `history-${String(i).padStart(2, "0")}`;
      await seedLore(entryId);
      await request(`/api/account/history/${entryId}`, "POST", {}, token);
    }
    const { data } = await request("/api/account/history", "GET", undefined, token);
    expect(data.count).toBe(30);
    expect(data.items.some((x: any) => x.entry_id === "history-01")).toBe(false);
    expect(data.items.some((x: any) => x.entry_id === "history-31")).toBe(true);
  });

  it("rejects invalid preferences and preserves valid partial updates", async () => {
    const token = await register("prefs@example.test");
    expect((await request("/api/account/preferences", "PATCH", { font_size: 201 }, token)).response.status).toBe(400);
    expect((await request("/api/account/preferences", "PATCH", { theme: "neon" }, token)).response.status).toBe(400);
    const update = await request("/api/account/preferences", "PATCH", { theme: "light" }, token);
    expect(update.response.status).toBe(200);
    expect(update.data.preferences).toMatchObject({ theme: "light", font_size: 100, reading_comfort: "standard" });
  });

  it("rejects invalid JSON for reader preference updates", async () => {
    const token = await register("badjson@example.test");
    const response = await worker.fetch(new Request("https://diada.test/api/account/preferences", {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{",
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("normalizes email and rejects duplicate reader accounts", async () => {
    await register("CaseUser@example.test");
    const duplicate = await request("/api/auth/register", "POST", {
      email: "caseuser@EXAMPLE.test", password: "A-secure-test-password-123",
    });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.data.error).toBe("account_exists");
  });

  it("allows login with valid credentials and rejects invalid credentials uniformly", async () => {
    await register("login@example.test");
    const success = await request("/api/auth/login", "POST", {
      email: "LOGIN@example.test", password: "A-secure-test-password-123",
    });
    expect(success.response.status).toBe(200);
    expect(success.data.access_token).toBeTruthy();
    const wrongPassword = await request("/api/auth/login", "POST", {
      email: "login@example.test", password: "wrong-password",
    });
    const unknownEmail = await request("/api/auth/login", "POST", {
      email: "missing@example.test", password: "wrong-password",
    });
    expect(wrongPassword.response.status).toBe(401);
    expect(unknownEmail.response.status).toBe(401);
    expect(wrongPassword.data.error).toBe("invalid_credentials");
    expect(unknownEmail.data.error).toBe("invalid_credentials");
  });

  it("revokes the current session on logout", async () => {
    const token = await register("logout@example.test");
    expect((await request("/api/auth/me", "GET", undefined, token)).response.status).toBe(200);
    expect((await request("/api/auth/logout", "POST", undefined, token)).response.status).toBe(200);
    const afterLogout = await request("/api/auth/me", "GET", undefined, token);
    expect(afterLogout.response.status).toBe(401);
    expect(afterLogout.data.error).toBe("unauthorized");
  });

  it("rejects expired sessions and malformed bearer tokens", async () => {
    const token = await register("expired@example.test");
    const user = await DB.prepare("SELECT id FROM users WHERE email=?").bind("expired@example.test").first<{id:string}>();
    await DB.prepare("UPDATE sessions SET expires_at=? WHERE user_id=?").bind("2000-01-01T00:00:00.000Z", user!.id).run();
    expect((await request("/api/auth/me", "GET", undefined, token)).response.status).toBe(401);
    const malformed = await worker.fetch(new Request("https://diada.test/api/auth/me", {
      headers: { authorization: "Bearer not-a-valid-session-token" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(malformed.status).toBe(401);
  });

  it("rate limits repeated authentication attempts", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const result = await request("/api/auth/login", "POST", {
        email: "unknown@example.test", password: "incorrect-password",
      });
      last = result.response.status;
    }
    expect(last).toBe(429);
  });

});


describe("Diada author API", () => {
  async function grantAuthor(token: string) {
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("denies reader role and keeps author operations behind server-side role checks", async () => {
    const reader = await register("author-denied@example.test");
    const denied = await request("/api/author/lore", "POST", {slug:"reader-draft",entry_type:"article",title:"Reader draft",body_markdown:"text"}, reader);
    expect(denied.response.status).toBe(403);
    expect(denied.data.error).toBe("forbidden");
  });

  it("creates private drafts, versions edits, publishes canon, and unpublishes from public API", async () => {
    const author = await register("author-ops@example.test");
    await grantAuthor(author);
    const created = await request("/api/author/lore", "POST", {
      slug:"test-author-entry",entry_type:"region",title:"Test Author Entry",summary:"Initial",body_markdown:"# First draft",
    }, author);
    expect(created.response.status).toBe(201);
    const entryId = created.data.item.id as string;
    expect(created.data.item).toMatchObject({canon_status:"draft",visibility:"private"});
    expect((await request("/api/lore/" + entryId)).response.status).toBe(404);
    const authorList = await request("/api/author/lore?status=draft&q=Test%20Author", "GET", undefined, author);
    expect(authorList.response.status).toBe(200);
    expect(authorList.data.items.some((item:any)=>item.id===entryId && item.visibility==="private")).toBe(true);
    const authorRead = await request("/api/author/lore/" + entryId, "GET", undefined, author);
    expect(authorRead.response.status).toBe(200);
    expect(authorRead.data.item.body_markdown).toBe("# First draft");
    const reader = await register("author-list-reader@example.test");
    expect((await request("/api/author/lore", "GET", undefined, reader)).response.status).toBe(403);
    expect((await request("/api/author/lore/" + entryId, "GET", undefined, reader)).response.status).toBe(403);

    const edit = await request("/api/author/lore/" + entryId, "PATCH", {title:"Updated Title",body_markdown:"# Revised"}, author);
    expect(edit.response.status).toBe(200);
    expect(edit.data.item.title).toBe("Updated Title");
    const versions = await request("/api/author/lore/" + entryId + "/versions", "GET", undefined, author);
    expect(versions.response.status).toBe(200);
    expect(versions.data.count).toBeGreaterThanOrEqual(2);
    expect(versions.data.items.some((v:any)=>v.title==="Test Author Entry")).toBe(true);

    const published = await request("/api/author/lore/" + entryId + "/publish", "POST", {}, author);
    expect(published.response.status).toBe(200);
    expect(published.data).toMatchObject({canon_status:"canon",visibility:"public"});
    expect((await request("/api/lore/" + entryId)).response.status).toBe(200);

    const unpublish = await request("/api/author/lore/" + entryId + "/unpublish", "POST", {}, author);
    expect(unpublish.response.status).toBe(200);
    expect((await request("/api/lore/" + entryId)).response.status).toBe(404);
    const audit = await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(entryId).first<{count:number}>();
    expect(audit!.count).toBeGreaterThanOrEqual(4);
  });

  it("manages author relations, rejects self-links and duplicate edges, and logs changes", async () => {
    const author=await register("author-relations@example.test");
    await grantAuthor(author);
    const one=await request("/api/author/lore","POST",{slug:"relation-one",entry_type:"article",title:"One",body_markdown:"first"},author);
    const two=await request("/api/author/lore","POST",{slug:"relation-two",entry_type:"article",title:"Two",body_markdown:"second"},author);
    expect(one.response.status).toBe(201);
    expect(two.response.status).toBe(201);
    const source=one.data.item.id,target=two.data.item.id;
    const self=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:source,relation_type:"related"},author);
    expect(self.response.status).toBe(400);
    const added=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"influenced_by",description:"Inspired the concept"},author);
    expect(added.response.status).toBe(201);
    expect(added.data.item).toMatchObject({from_entry_id:source,to_entry_id:target,relation_type:"influenced_by"});
    const duplicate=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"influenced_by"},author);
    expect(duplicate.response.status).toBe(409);
    const listed=await request("/api/author/lore/"+source+"/relations","GET",undefined,author);
    expect(listed.response.status).toBe(200);
    expect(listed.data.items).toHaveLength(1);
    expect(listed.data.items[0].linked_title).toBe("Two");
    expect(listed.data.items[0].direction).toBe("outgoing");
    const incoming=await request("/api/author/lore/"+target+"/relations","GET",undefined,author);
    expect(incoming.response.status).toBe(200);
    expect(incoming.data.items).toHaveLength(1);
    expect(incoming.data.items[0]).toMatchObject({direction:"incoming",linked_entry_id:source,linked_title:"One",relation_type:"influenced_by"});
    const deleted=await request("/api/author/relations/"+added.data.item.id,"DELETE",undefined,author);
    expect(deleted.response.status).toBe(200);
    const empty=await request("/api/author/lore/"+source+"/relations","GET",undefined,author);
    expect(empty.data.items).toHaveLength(0);
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(source).first<{count:number}>();
    expect(audit!.count).toBeGreaterThanOrEqual(2);
  });

  it("bounds and strictly validates author relation request bodies", async () => {
    const author=await register("author-relation-validation@example.test");
    await grantAuthor(author);
    const one=await request("/api/author/lore","POST",{slug:"relation-validation-one",entry_type:"article",title:"One",body_markdown:"first"},author);
    const two=await request("/api/author/lore","POST",{slug:"relation-validation-two",entry_type:"article",title:"Two",body_markdown:"second"},author);
    const source=one.data.item.id,target=two.data.item.id;
    for (const body of [
      {to_entry_id:target,relation_type:"related",admin:true},
      {to_entry_id:{id:target},relation_type:"related"},
      {to_entry_id:target,relation_type:"related",description:42},
    ]) {
      const result=await request("/api/author/lore/"+source+"/relations","POST",body,author);
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_relation_fields");
    }
    const oversized=await worker.fetch(new Request("https://diada.test/api/author/lore/"+source+"/relations",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"application/json"},
      body:JSON.stringify({to_entry_id:target,relation_type:"related",description:"x".repeat(16*1024)}),
    }),{DB,APP_ORIGIN:"https://diada.test"});
    expect(oversized.status).toBe(413);
    expect(await DB.prepare("SELECT id FROM entry_relations").first()).toBeNull();
    const valid=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"related",description:"Valid edge"},author);
    expect(valid.response.status).toBe(201);
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM entry_relations").first<{count:number}>())!.count).toBe(1);
  });

  it("bounds author lore create and edit bodies and rejects non-string fields", async () => {
    const author = await register("author-body-limit@example.test");
    await grantAuthor(author);
    const oversizedCreate = await worker.fetch(new Request("https://diada.test/api/author/lore", {
      method: "POST", headers: { authorization: "Bearer " + author, "content-type": "application/json" },
      body: JSON.stringify({ slug: "oversized-entry", entry_type: "article", title: "Oversized", body_markdown: "x".repeat(128 * 1024) }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(oversizedCreate.status).toBe(413);
    expect(await DB.prepare("SELECT id FROM lore_entries WHERE slug='oversized-entry'").first()).toBeNull();

    const created = await request("/api/author/lore", "POST", {
      slug: "bounded-entry", entry_type: "article", title: "Bounded", body_markdown: "Original text",
    }, author);
    expect(created.response.status).toBe(201);
    const entryId = created.data.item.id;
    const oversizedEdit = await worker.fetch(new Request("https://diada.test/api/author/lore/" + entryId, {
      method: "PATCH", headers: { authorization: "Bearer " + author, "content-type": "application/json" },
      body: JSON.stringify({ body_markdown: "x".repeat(128 * 1024) }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(oversizedEdit.status).toBe(413);
    const invalidType = await request("/api/author/lore/" + entryId, "PATCH", { title: { injected: true } }, author);
    expect(invalidType.response.status).toBe(400);
    expect((await request("/api/author/lore/" + entryId, "GET", undefined, author)).data.item.title).toBe("Bounded");
  });

  it("rejects malformed author content and slug conflicts", async () => {
    const author = await register("author-validation@example.test");
    await grantAuthor(author);
    const invalid = await request("/api/author/lore", "POST", {slug:"Bad slug!",entry_type:"article",title:"Nope",body_markdown:""}, author);
    expect(invalid.response.status).toBe(400);
    await request("/api/author/lore", "POST", {slug:"same-slug",entry_type:"article",title:"One",body_markdown:"body"}, author);
    const conflict = await request("/api/author/lore", "POST", {slug:"same-slug",entry_type:"article",title:"Two",body_markdown:"body"}, author);
    expect(conflict.response.status).toBe(409);
  });
});
  
  it("rejects unknown and non-string authentication payload fields", async () => {
    const registration = await worker.fetch(new Request("https://diada.test/api/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "strict-fields@example.test", password: "A-secure-test-password-123", role: "author" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(registration.status).toBe(400);
    expect(await registration.json()).toMatchObject({ error: "invalid_registration_fields" });
    const invalidType = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: {}, password: "secret" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(invalidType.status).toBe(400);
    expect(await invalidType.json()).toMatchObject({ error: "invalid_login_fields" });
  });

  it("rejects oversized registration and login bodies before parsing", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(16 * 1024 + 1),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: "request_too_large" });
    }
  });

  it("returns a client error for malformed JSON on registration and login", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{malformed",
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_json" });
    }
  });



describe("Authentication throttling", () => {
  it("blocks repeated login attempts from one client after the configured threshold", async () => {
    const headers = { "cf-connecting-ip": "198.51.100.77" };
    for (let attempt = 1; attempt <= 11; attempt++) {
      const result = await request("/api/auth/login", "POST", {
        email: "not-found@example.test", password: "A-secure-test-password-123",
      }, undefined, headers);
      expect(result.response.status).toBe(401);
    }
    const blocked = await request("/api/auth/login", "POST", {
      email: "not-found@example.test", password: "A-secure-test-password-123",
    }, undefined, headers);
    expect(blocked.response.status).toBe(429);
    expect(blocked.data.error).toBe("too_many_attempts");
    const stillBlocked = await request("/api/auth/register", "POST", {
      email: "blocked-register@example.test", password: "A-secure-test-password-123",
    }, undefined, headers);
    expect(stillBlocked.response.status).toBe(429);
    expect(stillBlocked.data.error).toBe("too_many_attempts");
  });
});


describe("Login credential bounds", () => {
  it("rejects oversized email and password values before password verification", async () => {
    for (const payload of [
      { email: "e".repeat(255) + "@example.test", password: "A-secure-test-password-123" },
      { email: "missing@example.test", password: "p".repeat(129) },
    ]) {
      const response = await request("/api/auth/login", "POST", payload);
      expect(response.response.status).toBe(401);
      expect(response.data.error).toBe("invalid_credentials");
    }
  });
});


describe("browser cookie sessions", () => {
  it("issues HttpOnly cookie, accepts it for account routes, and clears it on logout", async () => {
    const { response, data } = await request("/api/auth/register", "POST", {
      email: "cookie-reader@example.com",
      password: "A-secure-test-password-123",
      display_name: "Cookie Reader",
    }, undefined, { origin:"https://diada.test", "x-diada-session":"cookie" });
    expect(response.status).toBe(200);
    expect(data.access_token).toBeUndefined();
    expect(data.token_type).toBe("Cookie");
    const setCookie = response.headers.get("set-cookie") || "";
    expect(setCookie).toContain("diada_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=None");
    const token = setCookie.match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();
    const me = await request("/api/auth/me", "GET", undefined, undefined, { cookie:`diada_session=${token}`, origin:"https://diada.test" });
    expect(me.response.status).toBe(200);
    expect(me.data.user.email).toBe("cookie-reader@example.com");
    const logout = await request("/api/auth/logout", "POST", {}, undefined, {
      cookie:`diada_session=${token}`, origin:"https://diada.test", "x-diada-session":"cookie",
    });
    expect(logout.response.status).toBe(200);
    expect(logout.response.headers.get("set-cookie")).toContain("Max-Age=0");
    const afterLogout = await request("/api/auth/me", "GET", undefined, undefined, { cookie:`diada_session=${token}`, origin:"https://diada.test" });
    expect(afterLogout.response.status).toBe(401);
  });

  it("rejects cookie-authenticated state changes without the trusted origin marker", async () => {
    const token = await register("cookie-csrf@example.com");
    const rejected = await request("/api/account/preferences", "PATCH", { theme:"light" }, undefined, {
      cookie:`diada_session=${token}`, origin:"https://attacker.example",
    });
    expect(rejected.response.status).toBe(403);
    expect(rejected.data.error).toBe("csrf_origin_rejected");
  });
});


describe("Author media API", () => {
  async function grantAuthor(token: string) {
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("blocks reader accounts from media upload and delete operations", async () => {
    const reader=await register("media-write-reader@example.test");
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+reader,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(403);
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM media_assets").first<{count:number}>())!.count).toBe(0);
    expect((await MEDIA.list()).objects).toHaveLength(0);

    const deleteResponse=await request("/api/author/media/med_nonexistent","DELETE",undefined,reader);
    expect(deleteResponse.response.status).toBe(403);
    expect(deleteResponse.data.error).toBe("forbidden");
  });

  it("accepts only validated raster images from authors and keeps attached draft media private", async () => {
    const reader=await register("media-reader@example.test");
    const author=await register("media-author@example.test");
    await grantAuthor(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-draft",entry_type:"article",title:"Media draft",body_markdown:"Draft body"},author);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01,0x02,0x03]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png","x-media-filename":"world-map.png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const data=await upload.json() as any;
    expect(data.item).toMatchObject({entry_id:entryId,mime_type:"image/png",filename:"world-map.png",size_bytes:11});
    expect((await request("/api/author/media?entry_id="+entryId,"GET",undefined,author)).data.count).toBe(1);
    const denied=await worker.fetch(new Request("https://diada.test/api/media/"+data.item.id,{headers:{authorization:"Bearer "+reader}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(denied.status).toBe(404);
    const authorRead=await worker.fetch(new Request("https://diada.test/api/media/"+data.item.id,{headers:{authorization:"Bearer "+author}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(authorRead.status).toBe(200);
    expect(authorRead.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await authorRead.arrayBuffer())).toEqual(png);
    const bad=await worker.fetch(new Request("https://diada.test/api/author/media",{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:Uint8Array.from([1,2,3])}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(bad.status).toBe(400);
    const oversized=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},
      body:new Uint8Array(5*1024*1024+1),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(oversized.status).toBe(413);
    expect((await MEDIA.list()).objects).toHaveLength(1);
    const svg=await worker.fetch(new Request("https://diada.test/api/author/media",{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/svg+xml"},body:"<svg/>"}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(svg.status).toBe(415);
  });

  it("publishes attached media only with public canon and allows author deletion with audit", async () => {
    const author=await register("media-publish-author@example.test");
    await grantAuthor(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-public-entry",entry_type:"article",title:"Media entry",body_markdown:"Text"},author);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    const media=(await upload.json() as any).item.id;
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    expect((await request("/api/author/lore/"+entryId+"/publish","POST",{},author)).response.status).toBe(200);
    const publicRead=await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(publicRead.status).toBe(200);
    expect(publicRead.headers.get("cache-control")).toContain("public");
    expect((await request("/api/author/media/"+media,"DELETE",undefined,author)).response.status).toBe(200);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(media).first<{count:number}>();
    expect(audit!.count).toBe(2);
    const metadata=await DB.prepare("SELECT id FROM media_assets WHERE id=?").bind(media).first();
    expect(metadata).toBeNull();
    const objects=await MEDIA.list();
    expect(objects.objects).toHaveLength(0);
  });

  it("rejects content-type and file-signature mismatches without persisting media", async () => {
    const author=await register("media-mismatch-author@example.test");
    await grantAuthor(author);
    const fakePng=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const mismatch=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/jpeg"},body:fakePng,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json() as any).error).toBe("media_signature_mismatch");
    const unsupported=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"application/octet-stream"},body:fakePng,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(unsupported.status).toBe(415);
    const metadata=await DB.prepare("SELECT COUNT(*) AS count FROM media_assets").first<{count:number}>();
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='media.upload'").first<{count:number}>();
    expect(metadata!.count).toBe(0);
    expect(audit!.count).toBe(0);
    expect((await MEDIA.list()).objects).toHaveLength(0);
  });

  it("writes upload metadata and audit together in the successful path", async () => {
    const author=await register("media-audit-author@example.test");
    await grantAuthor(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const data=await upload.json() as any;
    const metadata=await DB.prepare("SELECT id,storage_key FROM media_assets WHERE id=?").bind(data.item.id).first<{id:string;storage_key:string}>();
    expect(metadata).toBeTruthy();
    const audit=await DB.prepare("SELECT action FROM audit_log WHERE target_id=?").bind(data.item.id).first<{action:string}>();
    expect(audit?.action).toBe("media.upload");
    expect((await MEDIA.get(metadata!.storage_key))?.size).toBe(png.length);
  });

  it("preserves media metadata and blob when the delete audit transaction fails", async () => {
    const author=await register("media-delete-failure@example.test");
    await grantAuthor(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const mediaId=(await upload.json() as any).item.id;
    const metadata=await DB.prepare("SELECT storage_key FROM media_assets WHERE id=?").bind(mediaId).first<{storage_key:string}>();
    expect(metadata).toBeTruthy();

    await DB.prepare("CREATE TRIGGER reject_media_delete_audit BEFORE INSERT ON audit_log WHEN NEW.action='media.delete' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const deletion=await request("/api/author/media/"+mediaId,"DELETE",undefined,author);
      expect(deletion.response.status).toBe(500);
      expect(deletion.data.error).toBe("media_metadata_delete_failed");
      expect(await DB.prepare("SELECT id FROM media_assets WHERE id=?").bind(mediaId).first()).toBeTruthy();
      expect((await MEDIA.get(metadata!.storage_key))?.size).toBe(png.length);
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_media_delete_audit").run();
    }
  });

});


describe("Media upload rollback when audit logging fails", () => {
  it("removes the blob and metadata if the upload audit insert fails", async () => {
    const author=await register("media-upload-audit-failure@example.test");
    const me=await request("/api/auth/me","GET",undefined,author);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    await DB.prepare("CREATE TRIGGER reject_media_upload_audit BEFORE INSERT ON audit_log WHEN NEW.action='media.upload' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    try {
      const response=await worker.fetch(new Request("https://diada.test/api/author/media",{
        method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
      }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
      expect(response.status).toBe(500);
      expect(await DB.prepare("SELECT id FROM media_assets").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='media.upload'").first()).toBeNull();
      const objects=await MEDIA.list();
      expect(objects.objects).toHaveLength(0);
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_media_upload_audit").run();
    }
  });
});


describe("Media visibility revocation", () => {
  it("stops serving attached media publicly as soon as its lore entry is unpublished", async () => {
    const author=await register("media-revoke-author@example.test");
    await grantAuthorForMedia(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-revoke-entry",entry_type:"article",title:"Visibility test",body_markdown:"Text"},author);
    expect(draft.response.status).toBe(201);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const mediaId=(await upload.json() as any).item.id;
    expect((await request("/api/author/lore/"+entryId+"/publish","POST",{},author)).response.status).toBe(200);
    const publicMedia=await worker.fetch(new Request("https://diada.test/api/media/"+mediaId,{headers:{origin:"https://diada.test"}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(publicMedia.status).toBe(200);
    expect(publicMedia.headers.get("cache-control")).toBe("public, max-age=300");
    expect(publicMedia.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(publicMedia.headers.get("access-control-allow-credentials")).toBe("true");
    expect((await request("/api/author/lore/"+entryId+"/unpublish","POST",{},author)).response.status).toBe(200);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+mediaId),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+mediaId,{headers:{authorization:"Bearer "+author}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(200);
  });

  async function grantAuthorForMedia(token: string) {
    const me=await request("/api/auth/me","GET",undefined,token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("keeps media metadata listing behind author access and never exposes storage keys", async () => {
    const reader=await register("media-list-reader@example.test");
    const author=await register("media-list-author@example.test");
    await grantAuthorForMedia(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png","x-media-filename":"private.png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const item=(await upload.json() as any).item;
    const readerList=await request("/api/author/media","GET",undefined,reader);
    expect(readerList.response.status).toBe(403);
    const authorList=await request("/api/author/media","GET",undefined,author);
    expect(authorList.response.status).toBe(200);
    expect(authorList.data.items).toHaveLength(1);
    expect(authorList.data.items[0]).toMatchObject({id:item.id,filename:"private.png",mime_type:"image/png"});
    expect(authorList.data.items[0].storage_key).toBeUndefined();
  });
});


describe("Lore relation audit atomicity", () => {
  async function authorToken(email: string) {
    const token = await register(email);
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    return token;
  }

  it("rolls back relation creation when audit insertion fails", async () => {
    const author = await authorToken("relation-create-audit@example.test");
    await seedLore("relation-source");
    await seedLore("relation-target");
    await DB.prepare("CREATE TRIGGER reject_relation_create_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.relation.create' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/relation-source/relations", "POST", {
        to_entry_id: "relation-target", relation_type: "related_to",
      }, author);
      expect(result.response.status).toBe(409);
      expect(await DB.prepare("SELECT id FROM entry_relations").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.relation.create'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_relation_create_audit").run();
    }
  });

  it("preserves relation when audit insertion fails during deletion", async () => {
    const author = await authorToken("relation-delete-audit@example.test");
    await seedLore("relation-delete-source");
    await seedLore("relation-delete-target");
    const created = await request("/api/author/lore/relation-delete-source/relations", "POST", {
      to_entry_id: "relation-delete-target", relation_type: "related_to",
    }, author);
    expect(created.response.status).toBe(201);
    const relationId = created.data.item.id;
    await DB.prepare("CREATE TRIGGER reject_relation_delete_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.relation.delete' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/relations/" + relationId, "DELETE", undefined, author);
      expect(result.response.status).toBe(500);
      expect(await DB.prepare("SELECT id FROM entry_relations WHERE id=?").bind(relationId).first()).toBeTruthy();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.relation.delete'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_relation_delete_audit").run();
    }
  });
});


describe("Publish and unpublish audit atomicity", () => {
  async function authorToken(email: string) {
    const token = await register(email);
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    return token;
  }

  it("keeps a draft private and creates no version if publish audit fails", async () => {
    const author = await authorToken("publish-audit-failure@example.test");
    await seedLore("publish-audit-entry", "private", "draft");
    await DB.prepare("CREATE TRIGGER reject_publish_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.publish' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/publish-audit-entry/publish", "POST", {}, author);
      expect(result.response.status).toBe(500);
      const entry = await DB.prepare("SELECT canon_status,visibility FROM lore_entries WHERE id='publish-audit-entry'").first<any>();
      expect(entry).toEqual({canon_status:"draft",visibility:"private"});
      expect(await DB.prepare("SELECT id FROM entry_versions WHERE entry_id='publish-audit-entry'").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.publish'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_publish_audit").run();
    }
  });

  it("keeps public visibility and creates no version if unpublish audit fails", async () => {
    const author = await authorToken("unpublish-audit-failure@example.test");
    await seedLore("unpublish-audit-entry", "public", "canon");
    await DB.prepare("CREATE TRIGGER reject_unpublish_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.unpublish' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/unpublish-audit-entry/unpublish", "POST", {}, author);
      expect(result.response.status).toBe(500);
      const entry = await DB.prepare("SELECT canon_status,visibility FROM lore_entries WHERE id='unpublish-audit-entry'").first<any>();
      expect(entry).toEqual({canon_status:"canon",visibility:"public"});
      expect(await DB.prepare("SELECT id FROM entry_versions WHERE entry_id='unpublish-audit-entry'").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.unpublish'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_unpublish_audit").run();
    }
  });
});


describe("Account suspension enforcement", () => {
  it("invalidates existing sessions across reader and author endpoints when an account is suspended", async () => {
    const token = await register("suspended-session@example.test");
    const me = await request("/api/auth/me", "GET", undefined, token);
    expect(me.response.status).toBe(200);

    await DB.prepare("UPDATE users SET account_status='suspended' WHERE id=?").bind(me.data.user.id).run();

    const loginAfterSuspension = await request("/api/auth/login", "POST", { email: "suspended-session@example.test", password: "A-secure-test-password-123" });
    expect(loginAfterSuspension.response.status).toBe(401);
    expect(loginAfterSuspension.data.error).toBe("invalid_credentials");
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id=?").bind(me.data.user.id).first<{count:number}>()).toMatchObject({count:1});

    const current = await request("/api/auth/me", "GET", undefined, token);
    expect(current.response.status).toBe(401);
    expect(current.data.error).toBe("unauthorized");

    const progress = await request("/api/account/reading-progress", "GET", undefined, token);
    expect(progress.response.status).toBe(401);
    expect(progress.data.error).toBe("unauthorized");

    const authorList = await request("/api/author/lore", "GET", undefined, token);
    expect(authorList.response.status).toBe(401);
    expect(authorList.data.error).toBe("unauthorized");
  });
});


describe("Editorial role revocation enforcement", () => {
  it("removes author API access from an existing reader session when the role is revoked", async () => {
    const token = await register("role-revocation-session@example.test");
    const me = await request("/api/auth/me", "GET", undefined, token);
    expect(me.response.status).toBe(200);

    const beforeGrant = await request("/api/author/lore", "GET", undefined, token);
    expect(beforeGrant.response.status).toBe(403);

    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    const afterGrant = await request("/api/author/lore", "GET", undefined, token);
    expect(afterGrant.response.status).toBe(200);

    await DB.prepare("DELETE FROM user_roles WHERE user_id=? AND role_id='role_author'").bind(me.data.user.id).run();
    const afterRevoke = await request("/api/author/lore", "GET", undefined, token);
    expect(afterRevoke.response.status).toBe(403);
    expect(afterRevoke.data.error).toBe("forbidden");

    const readerSession = await request("/api/auth/me", "GET", undefined, token);
    expect(readerSession.response.status).toBe(200);
  });
});


describe("Logout session revocation", () => {
  it("revokes the bearer session immediately and prevents reuse", async () => {
    const token = await register("logout-revocation@example.test");
    const before = await request("/api/auth/me", "GET", undefined, token);
    expect(before.response.status).toBe(200);

    const logout = await request("/api/auth/logout", "POST", {}, token);
    expect(logout.response.status).toBe(200);

    const after = await request("/api/auth/me", "GET", undefined, token);
    expect(after.response.status).toBe(401);
    expect(after.data.error).toBe("unauthorized");
    const progress = await request("/api/account/reading-progress", "GET", undefined, token);
    expect(progress.response.status).toBe(401);
  });
});


describe("Cookie logout session revocation", () => {
  it("clears the browser cookie and revokes its server session", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-logout@example.test",password:"long-enough-password-123",display_name:"Cookie reader"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const setCookie=registration.headers.get("set-cookie")||"";
    const token=setCookie.match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=None");

    const me=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(me.status).toBe(200);

    const logout=await worker.fetch(new Request(origin+"/api/auth/logout",{
      method:"POST",
      headers:{cookie:"diada_session="+token,origin,"x-diada-session":"cookie","content-type":"application/json"},
      body:"{}",
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(logout.status).toBe(200);
    const cleared=logout.headers.get("set-cookie")||"";
    expect(cleared).toContain("diada_session=");
    expect(cleared).toContain("Max-Age=0");

    const reused=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(reused.status).toBe(401);
  });
});


describe("Cookie CSRF marker enforcement", () => {
  it("rejects same-origin cookie writes without the explicit cookie-mode header", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-marker@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const token=(registration.headers.get("set-cookie")||"").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const rejected=await worker.fetch(new Request(origin+"/api/account/preferences",{
      method:"PATCH",
      headers:{"content-type":"application/json","cookie":"diada_session="+token,"origin":origin},
      body:JSON.stringify({theme:"light"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toMatchObject({error:"csrf_origin_rejected"});

    const unchanged=await worker.fetch(new Request(origin+"/api/account/preferences",{
      headers:{"cookie":"diada_session="+token,"origin":origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({preferences:{theme:"dark"}});
  });
});


describe("Expired session enforcement", () => {
  it("rejects expired bearer sessions on identity, reader, and author routes", async () => {
    const token=await register("expired-session@example.test");
    const me=await request("/api/auth/me","GET",undefined,token);
    expect(me.response.status).toBe(200);
    await DB.prepare("UPDATE sessions SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id=?").bind(me.data.user.id).run();

    for (const path of ["/api/auth/me","/api/account/preferences","/api/account/favorites","/api/account/reading-progress","/api/author/lore"]) {
      const result=await request(path,"GET",undefined,token);
      expect(result.response.status).toBe(401);
      expect(result.data.error).toBe("unauthorized");
    }
  });
});


describe("Expired cookie session enforcement", () => {
  it("rejects expired browser-cookie sessions on identity and mutation routes", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"expired-cookie-session@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const token=(registration.headers.get("set-cookie")||"").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const me=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(me.status).toBe(200);
    const user=await me.json() as {user:{id:string}};
    await DB.prepare("UPDATE sessions SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id=?").bind(user.user.id).run();

    const identity=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(identity.status).toBe(401);

    const mutation=await worker.fetch(new Request(origin+"/api/account/preferences",{
      method:"PATCH",
      headers:{"content-type":"application/json","cookie":"diada_session="+token,origin,"x-diada-session":"cookie"},
      body:JSON.stringify({theme:"light"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(mutation.status).toBe(401);
    expect(await mutation.json()).toMatchObject({error:"unauthorized"});

    const unchanged=await DB.prepare("SELECT theme FROM user_preferences WHERE user_id=?").bind(user.user.id).first<{theme:string}>();
    expect(unchanged).toEqual({theme:"dark"});
  });
});


describe("Session cookie scope and attributes", () => {
  it("limits the session cookie to API paths and prevents JavaScript access", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-scope@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const cookie=registration.headers.get("set-cookie")||"";
    expect(cookie).toContain("Path=/api");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=None");
    expect(cookie).toContain("Max-Age=2592000");
    expect(cookie).not.toContain("Domain=");
  });

  it("does not issue a cookie session unless the explicit cookie mode is requested", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin},
      body:JSON.stringify({email:"bearer-only-cookie@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    expect(registration.headers.get("set-cookie")).toBeNull();
    expect((await registration.json()).access_token).toBeTruthy();
  });
});


describe("Login throttling", () => {
  it("blocks repeated invalid password attempts for the same client", async () => {
    const email="rate-limit-reader@example.test";
    await register(email);
    const wrongPassword="Wrong-password-for-rate-limit-test";
    let last:any;
    for(let i=0;i<11;i++){
      last=await request("/api/auth/login","POST",{email,password:wrongPassword});
    }
    expect(last.response.status).toBe(429);
    expect(last.data.error).toBe("too_many_attempts");

    const valid=await request("/api/auth/login","POST",{email,password:"A-secure-test-password-123"});
    expect(valid.response.status).toBe(429);
    expect(valid.data.error).toBe("too_many_attempts");
  });
});


describe("Authentication rate limiting", () => {
  it("limits repeated login attempts by client IP and returns 429 at the threshold", async () => {
    const ip="198.51.100.77";
    for (let attempt=1; attempt<=11; attempt++) {
      const response=await worker.fetch(new Request("https://diada.test/api/auth/login",{
        method:"POST",
        headers:{"content-type":"application/json","cf-connecting-ip":ip},
        body:"{",
      }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
      expect(response.status).toBe(400);
    }

    const limited=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:"{",
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({error:"too_many_attempts"});
  });
});


describe("Shared authentication rate limit", () => {
  it("blocks registration when the client's login attempt counter is already at threshold", async () => {
    const ip="198.51.100.91";
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip)));
    const keyHash=btoa(String.fromCharCode(...digest)).replace(/[+]/g,"-").replace(/[\\/]/g,"_").replace(/=+$/g,"");
    await DB.prepare("INSERT INTO auth_rate_limits(key_hash,attempt_count,window_started_at,blocked_until) VALUES(?,11,?,NULL)")
      .bind(keyHash,new Date().toISOString()).run();

    const registration=await worker.fetch(new Request("https://diada.test/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email:"shared-auth-rate-limit@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(registration.status).toBe(429);
    expect(await registration.json()).toMatchObject({error:"too_many_attempts"});
    expect(await DB.prepare("SELECT id FROM users WHERE email='shared-auth-rate-limit@example.test'").first()).toBeNull();
  });
});


describe("Authentication rate limit window reset", () => {
  it("clears an expired attempt window and permits a fresh bounded request", async () => {
    const ip="198.51.100.78";
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip)));
    const keyHash=btoa(String.fromCharCode(...digest)).replace(/[+]/g,"-").replace(/[\/]/g,"_").replace(/=+$/g,"");
    await DB.prepare("INSERT INTO auth_rate_limits(key_hash,attempt_count,window_started_at,blocked_until) VALUES(?,12,?,?)")
      .bind(keyHash,new Date(Date.now()-20*60_000).toISOString(),new Date(Date.now()-1).toISOString()).run();

    const response=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:"{",
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(response.status).toBe(400);

    const row=await DB.prepare("SELECT attempt_count,blocked_until FROM auth_rate_limits WHERE key_hash=?").bind(keyHash).first<{attempt_count:number;blocked_until:string|null}>();
    expect(row).toMatchObject({attempt_count:1,blocked_until:null});
  });
});


describe("Authentication rate limit recovery", () => {
  it("allows login again after the configured block window expires", async () => {
    const ip="198.51.100.109";
    const email="rate-limit-recovery@example.test";
    const registration=await worker.fetch(new Request("https://diada.test/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(registration.status).toBe(200);

    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip)));
    const keyHash=btoa(String.fromCharCode(...digest)).replace(/[+]/g,"-").replace(/[\\/]/g,"_").replace(/=+$/g,"");
    await DB.prepare("UPDATE auth_rate_limits SET attempt_count=12,blocked_until=? WHERE key_hash=?")
      .bind(new Date(Date.now()+15*60_000).toISOString(),keyHash).run();

    const blocked=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(blocked.status).toBe(429);

    await DB.prepare("UPDATE auth_rate_limits SET blocked_until='2000-01-01T00:00:00.000Z',window_started_at='2000-01-01T00:00:00.000Z' WHERE key_hash=?").bind(keyHash).run();
    const recovered=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(recovered.status).toBe(200);
  });
});ort { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import worker from "../src/index";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test worker'); } }",
  compatibilityDate: "2026-12-30",
  d1Databases: { DB: "diada-test" },
  r2Buckets: { MEDIA: "diada-media-test" },
});
let DB: D1Database;
let MEDIA: R2Bucket;

async function executeSqlStatements(sql: string) {
  // D1 exec's script parser can mishandle migration text in this Miniflare setup.
  // Run each semicolon-delimited statement separately through the prepared-statement API.
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await DB.prepare(statement).run();
  }
}

async function request(path: string, method = "GET", body?: unknown, token?: string, extraHeaders?: Record<string,string>) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  for (const [name,value] of Object.entries(extraHeaders || {})) headers.set(name,value);
  const req = new Request(`https://diada.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await worker.fetch(req, { DB, MEDIA, APP_ORIGIN: "https://diada.test" });
  return { response, data: await response.json() as any };
}

async function register(email: string) {
  const { response, data } = await request("/api/auth/register", "POST", {
    email, password: "A-secure-test-password-123", display_name: "Test Reader",
  });
  expect(response.status).toBe(200);
  return data.access_token as string;
}

async function seedLore(id: string, visibility = "public", canon = "canon") {
  await DB.prepare(
    "INSERT INTO lore_entries(id,slug,entry_type,title,summary,body_markdown,canon_status,visibility) VALUES(?,?, 'article', ?, 'summary', 'body', ?, ?)"
  ).bind(id, id, `Entry ${id}`, canon, visibility).run();
}

beforeAll(async () => {
  DB = await mf.getD1Database("DB");
  MEDIA = await mf.getR2Bucket("MEDIA");
  const schema = await readFile(new URL("../schema/0001_initial.sql", import.meta.url), "utf8");
  const authLimits = await readFile(new URL("../schema/0002_auth_rate_limits.sql", import.meta.url), "utf8");
  const d1Schema = schema.replace(/^PRAGMA foreign_keys = ON;\s*/m, "");
  await executeSqlStatements(d1Schema);
  await executeSqlStatements(authLimits);
});

beforeEach(async () => {
  const stored = await MEDIA.list();
  if (stored.objects.length) await MEDIA.delete(stored.objects.map((object) => object.key));
  await executeSqlStatements("DELETE FROM audit_log; DELETE FROM media_assets; DELETE FROM entry_versions; DELETE FROM sessions; DELETE FROM favorites; DELETE FROM reading_progress; DELETE FROM reading_history; DELETE FROM user_preferences; DELETE FROM user_credentials; DELETE FROM user_roles; DELETE FROM lore_entries; DELETE FROM users; DELETE FROM auth_rate_limits;");
});

afterAll(async () => {
  await mf.dispose();
});

describe("CORS origin policy", () => {
  it("allows credentials only for the exact configured site origin", async () => {
    const allowed = await worker.fetch(new Request("https://diada.test/api/health", {
      headers: { origin: "https://diada.test" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowed.headers.get("vary")).toBe("Origin");

    const rejected = await worker.fetch(new Request("https://diada.test/api/health", {
      headers: { origin: "https://attacker.example" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
    expect(rejected.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("does not grant a wildcard origin on preflight", async () => {
    const response = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "OPTIONS",
      headers: { origin: "https://attacker.example", "access-control-request-method": "POST" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

describe("Diada reader API", () => {
  it("requires authentication for account endpoints", async () => {
    for (const path of ["/api/account/preferences", "/api/account/favorites", "/api/account/history", "/api/account/reading-progress"]) {
      const { response, data } = await request(path);
      expect(response.status).toBe(401);
      expect(data.error).toBe("unauthorized");
    }
  });

  it("rejects auth requests without JSON content type before rate limiting", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ email: "reader@example.test", password: "A-secure-test-password-123" }),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(415);
      expect(await response.json()).toMatchObject({ error: "unsupported_media_type" });
    }
    const limits = await DB.prepare("SELECT COUNT(*) AS count FROM auth_rate_limits").first<{count:number}>();
    expect(limits?.count).toBe(0);
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM users").first<{count:number}>()).toMatchObject({count:0});
  });

  it("rejects malformed and unexpected auth payloads without creating accounts or sessions", async () => {
    const cases = [
      ["/api/auth/register", "{", "invalid_json"],
      ["/api/auth/register", "[]", "invalid_json"],
      ["/api/auth/register", JSON.stringify({ email: "bad@example.test", password: "A-secure-test-password-123", role: "author" }), "invalid_registration_fields"],
      ["/api/auth/register", JSON.stringify({ email: "master-attempt@example.test", password: "A-secure-test-password-123", role: "master", roles: ["reader", "author", "master"], permissions: ["*"] }), "invalid_registration_fields"],
      ["/api/auth/login", "{", "invalid_json"],
      ["/api/auth/login", "[]", "invalid_json"],
      ["/api/auth/login", JSON.stringify({ email: "bad@example.test", password: "A-secure-test-password-123", role: "author" }), "invalid_login_fields"],
    ] as const;
    for (const [path, body, error] of cases) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error });
    }
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM users").first<{count:number}>()).toMatchObject({count:0});
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM sessions").first<{count:number}>()).toMatchObject({count:0});
  });

  it("includes exact-origin credentialed CORS headers on successful bearer auth responses", async () => {
    const headers = { origin: "https://diada.test", "content-type": "application/json" };
    const registerResponse = await worker.fetch(new Request("https://diada.test/api/auth/register", {
      method: "POST", headers,
      body: JSON.stringify({ email: "cors-auth@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(registerResponse.status).toBe(200);
    expect(registerResponse.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(registerResponse.headers.get("access-control-allow-credentials")).toBe("true");
    const loginResponse = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "POST", headers,
      body: JSON.stringify({ email: "cors-auth@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(loginResponse.status).toBe(200);
    expect(loginResponse.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(loginResponse.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("registers reader-only accounts and returns a usable session", async () => {
    const token = await register("reader@example.test");
    const { response, data } = await request("/api/auth/me", "GET", undefined, token);
    expect(response.status).toBe(200);
    expect(data.user.roles).toEqual(["reader"]);
  });

  it("rejects malformed public lore pagination and filter inputs", async () => {
    for (const limit of ["abc", "1.5", "0", "-2"]) {
      const result = await request("/api/lore?limit=" + encodeURIComponent(limit));
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_limit");
    }
    for (const type of ["bad type", "x".repeat(61), "%"]) {
      const result = await request("/api/lore?type=" + encodeURIComponent(type));
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_type");
    }
    const longQuery = await request("/api/lore?q=" + "x".repeat(101));
    expect(longQuery.response.status).toBe(400);
    expect(longQuery.data.error).toBe("invalid_query");
    const capped = await request("/api/lore?limit=500");
    expect(capped.response.status).toBe(200);
    expect((await request("/api/lore?type=article&q=valid")).response.status).toBe(200);
  });

  it("does not expose private, draft, or deleted lore to public endpoints", async () => {
    await seedLore("public-entry");
    await seedLore("private-entry", "private", "canon");
    await seedLore("draft-entry", "public", "draft");
    await DB.prepare("UPDATE lore_entries SET deleted_at=CURRENT_TIMESTAMP WHERE id='public-entry'").run();
    const { data } = await request("/api/lore");
    expect(data.items.map((x: any) => x.id)).toEqual([]);
    for (const id of ["private-entry", "draft-entry", "public-entry"]) {
      const detail = await request(`/api/lore/${id}`);
      expect(detail.response.status).toBe(404);
    }
  });

  it("keeps favorites isolated between reader accounts and makes add/remove idempotent", async () => {
    const alice = await register("alice@example.test");
    const bob = await register("bob@example.test");
    await seedLore("fav-entry");
    expect((await request("/api/account/favorites/fav-entry", "PUT", {}, alice)).response.status).toBe(200);
    await request("/api/account/favorites/fav-entry", "PUT", {}, alice);
    expect((await request("/api/account/favorites", "GET", undefined, alice)).data.count).toBe(1);
    expect((await request("/api/account/favorites", "GET", undefined, bob)).data.count).toBe(0);
    await request("/api/account/favorites/fav-entry", "DELETE", undefined, alice);
    expect((await request("/api/account/favorites", "GET", undefined, alice)).data.count).toBe(0);
  });

  it("rejects unknown preference fields without applying partial updates", async () => {
    const token = await register("prefs-fields@example.test");
    const { response, data } = await request("/api/account/preferences", "PATCH", { theme: "light", admin: true }, token);
    expect(response.status).toBe(400);
    expect(data.error).toBe("invalid_preference_fields");
    const current = await request("/api/account/preferences", "GET", undefined, token);
    expect(current.data.preferences.theme).toBe("dark");
  });

  it("bounds and strictly validates reader account request bodies", async () => {
    const token = await register("account-body-validation@example.test");
    const unknownPreference = await request("/api/account/preferences", "PATCH", { theme: "light", admin: true }, token);
    expect(unknownPreference.response.status).toBe(400);
    const wrongPreferenceType = await request("/api/account/preferences", "PATCH", { font_size: "120" }, token);
    expect(wrongPreferenceType.response.status).toBe(400);
    await seedLore("bounded-progress-entry");
    const unknownProgress = await request("/api/account/reading-progress/bounded-progress-entry", "PUT", { progress: 0.5, admin: true }, token);
    expect(unknownProgress.response.status).toBe(400);
    expect(unknownProgress.data.error).toBe("invalid_progress_fields");

    for (const [path, method, body] of [
      ["/api/account/preferences", "PATCH", { theme: "light" }],
      ["/api/account/reading-progress/bounded-progress-entry", "PUT", { progress: 0.5 }],
    ] as const) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(body).padEnd(16 * 1024 + 1, " "),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: "request_too_large" });
    }
    expect((await request("/api/account/preferences", "GET", undefined, token)).data.preferences.theme).toBe("dark");
    expect((await request("/api/account/reading-progress", "GET", undefined, token)).data.count).toBe(0);
  });

  it("validates reading progress and only saves the authenticated user's data", async () => {
    const alice = await register("progress@example.test");
    const bob = await register("other-progress@example.test");
    await seedLore("progress-entry");
    expect((await request("/api/account/reading-progress/progress-entry", "PUT", { progress: 1.5 }, alice)).response.status).toBe(400);
    expect((await request("/api/account/reading-progress/progress-entry", "PUT", { progress: 0.6, last_position: "chapter-2" }, alice)).response.status).toBe(200);
    expect((await request("/api/account/reading-progress", "GET", undefined, alice)).data.count).toBe(1);
    expect((await request("/api/account/reading-progress", "GET", undefined, bob)).data.count).toBe(0);
  });

  it("limits reading history to the latest 30 unique entries", async () => {
    const token = await register("history@example.test");
    for (let i = 1; i <= 31; i++) {
      const entryId = `history-${String(i).padStart(2, "0")}`;
      await seedLore(entryId);
      await request(`/api/account/history/${entryId}`, "POST", {}, token);
    }
    const { data } = await request("/api/account/history", "GET", undefined, token);
    expect(data.count).toBe(30);
    expect(data.items.some((x: any) => x.entry_id === "history-01")).toBe(false);
    expect(data.items.some((x: any) => x.entry_id === "history-31")).toBe(true);
  });

  it("rejects invalid preferences and preserves valid partial updates", async () => {
    const token = await register("prefs@example.test");
    expect((await request("/api/account/preferences", "PATCH", { font_size: 201 }, token)).response.status).toBe(400);
    expect((await request("/api/account/preferences", "PATCH", { theme: "neon" }, token)).response.status).toBe(400);
    const update = await request("/api/account/preferences", "PATCH", { theme: "light" }, token);
    expect(update.response.status).toBe(200);
    expect(update.data.preferences).toMatchObject({ theme: "light", font_size: 100, reading_comfort: "standard" });
  });

  it("rejects invalid JSON for reader preference updates", async () => {
    const token = await register("badjson@example.test");
    const response = await worker.fetch(new Request("https://diada.test/api/account/preferences", {
      method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{",
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("normalizes email and rejects duplicate reader accounts", async () => {
    await register("CaseUser@example.test");
    const duplicate = await request("/api/auth/register", "POST", {
      email: "caseuser@EXAMPLE.test", password: "A-secure-test-password-123",
    });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.data.error).toBe("account_exists");
  });

  it("allows login with valid credentials and rejects invalid credentials uniformly", async () => {
    await register("login@example.test");
    const success = await request("/api/auth/login", "POST", {
      email: "LOGIN@example.test", password: "A-secure-test-password-123",
    });
    expect(success.response.status).toBe(200);
    expect(success.data.access_token).toBeTruthy();
    const wrongPassword = await request("/api/auth/login", "POST", {
      email: "login@example.test", password: "wrong-password",
    });
    const unknownEmail = await request("/api/auth/login", "POST", {
      email: "missing@example.test", password: "wrong-password",
    });
    expect(wrongPassword.response.status).toBe(401);
    expect(unknownEmail.response.status).toBe(401);
    expect(wrongPassword.data.error).toBe("invalid_credentials");
    expect(unknownEmail.data.error).toBe("invalid_credentials");
  });

  it("revokes the current session on logout", async () => {
    const token = await register("logout@example.test");
    expect((await request("/api/auth/me", "GET", undefined, token)).response.status).toBe(200);
    expect((await request("/api/auth/logout", "POST", undefined, token)).response.status).toBe(200);
    const afterLogout = await request("/api/auth/me", "GET", undefined, token);
    expect(afterLogout.response.status).toBe(401);
    expect(afterLogout.data.error).toBe("unauthorized");
  });

  it("rejects expired sessions and malformed bearer tokens", async () => {
    const token = await register("expired@example.test");
    const user = await DB.prepare("SELECT id FROM users WHERE email=?").bind("expired@example.test").first<{id:string}>();
    await DB.prepare("UPDATE sessions SET expires_at=? WHERE user_id=?").bind("2000-01-01T00:00:00.000Z", user!.id).run();
    expect((await request("/api/auth/me", "GET", undefined, token)).response.status).toBe(401);
    const malformed = await worker.fetch(new Request("https://diada.test/api/auth/me", {
      headers: { authorization: "Bearer not-a-valid-session-token" },
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(malformed.status).toBe(401);
  });

  it("rate limits repeated authentication attempts", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const result = await request("/api/auth/login", "POST", {
        email: "unknown@example.test", password: "incorrect-password",
      });
      last = result.response.status;
    }
    expect(last).toBe(429);
  });

});


describe("Diada author API", () => {
  async function grantAuthor(token: string) {
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("denies reader role and keeps author operations behind server-side role checks", async () => {
    const reader = await register("author-denied@example.test");
    const denied = await request("/api/author/lore", "POST", {slug:"reader-draft",entry_type:"article",title:"Reader draft",body_markdown:"text"}, reader);
    expect(denied.response.status).toBe(403);
    expect(denied.data.error).toBe("forbidden");
  });

  it("creates private drafts, versions edits, publishes canon, and unpublishes from public API", async () => {
    const author = await register("author-ops@example.test");
    await grantAuthor(author);
    const created = await request("/api/author/lore", "POST", {
      slug:"test-author-entry",entry_type:"region",title:"Test Author Entry",summary:"Initial",body_markdown:"# First draft",
    }, author);
    expect(created.response.status).toBe(201);
    const entryId = created.data.item.id as string;
    expect(created.data.item).toMatchObject({canon_status:"draft",visibility:"private"});
    expect((await request("/api/lore/" + entryId)).response.status).toBe(404);
    const authorList = await request("/api/author/lore?status=draft&q=Test%20Author", "GET", undefined, author);
    expect(authorList.response.status).toBe(200);
    expect(authorList.data.items.some((item:any)=>item.id===entryId && item.visibility==="private")).toBe(true);
    const authorRead = await request("/api/author/lore/" + entryId, "GET", undefined, author);
    expect(authorRead.response.status).toBe(200);
    expect(authorRead.data.item.body_markdown).toBe("# First draft");
    const reader = await register("author-list-reader@example.test");
    expect((await request("/api/author/lore", "GET", undefined, reader)).response.status).toBe(403);
    expect((await request("/api/author/lore/" + entryId, "GET", undefined, reader)).response.status).toBe(403);

    const edit = await request("/api/author/lore/" + entryId, "PATCH", {title:"Updated Title",body_markdown:"# Revised"}, author);
    expect(edit.response.status).toBe(200);
    expect(edit.data.item.title).toBe("Updated Title");
    const versions = await request("/api/author/lore/" + entryId + "/versions", "GET", undefined, author);
    expect(versions.response.status).toBe(200);
    expect(versions.data.count).toBeGreaterThanOrEqual(2);
    expect(versions.data.items.some((v:any)=>v.title==="Test Author Entry")).toBe(true);

    const published = await request("/api/author/lore/" + entryId + "/publish", "POST", {}, author);
    expect(published.response.status).toBe(200);
    expect(published.data).toMatchObject({canon_status:"canon",visibility:"public"});
    expect((await request("/api/lore/" + entryId)).response.status).toBe(200);

    const unpublish = await request("/api/author/lore/" + entryId + "/unpublish", "POST", {}, author);
    expect(unpublish.response.status).toBe(200);
    expect((await request("/api/lore/" + entryId)).response.status).toBe(404);
    const audit = await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(entryId).first<{count:number}>();
    expect(audit!.count).toBeGreaterThanOrEqual(4);
  });

  it("manages author relations, rejects self-links and duplicate edges, and logs changes", async () => {
    const author=await register("author-relations@example.test");
    await grantAuthor(author);
    const one=await request("/api/author/lore","POST",{slug:"relation-one",entry_type:"article",title:"One",body_markdown:"first"},author);
    const two=await request("/api/author/lore","POST",{slug:"relation-two",entry_type:"article",title:"Two",body_markdown:"second"},author);
    expect(one.response.status).toBe(201);
    expect(two.response.status).toBe(201);
    const source=one.data.item.id,target=two.data.item.id;
    const self=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:source,relation_type:"related"},author);
    expect(self.response.status).toBe(400);
    const added=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"influenced_by",description:"Inspired the concept"},author);
    expect(added.response.status).toBe(201);
    expect(added.data.item).toMatchObject({from_entry_id:source,to_entry_id:target,relation_type:"influenced_by"});
    const duplicate=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"influenced_by"},author);
    expect(duplicate.response.status).toBe(409);
    const listed=await request("/api/author/lore/"+source+"/relations","GET",undefined,author);
    expect(listed.response.status).toBe(200);
    expect(listed.data.items).toHaveLength(1);
    expect(listed.data.items[0].linked_title).toBe("Two");
    expect(listed.data.items[0].direction).toBe("outgoing");
    const incoming=await request("/api/author/lore/"+target+"/relations","GET",undefined,author);
    expect(incoming.response.status).toBe(200);
    expect(incoming.data.items).toHaveLength(1);
    expect(incoming.data.items[0]).toMatchObject({direction:"incoming",linked_entry_id:source,linked_title:"One",relation_type:"influenced_by"});
    const deleted=await request("/api/author/relations/"+added.data.item.id,"DELETE",undefined,author);
    expect(deleted.response.status).toBe(200);
    const empty=await request("/api/author/lore/"+source+"/relations","GET",undefined,author);
    expect(empty.data.items).toHaveLength(0);
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(source).first<{count:number}>();
    expect(audit!.count).toBeGreaterThanOrEqual(2);
  });

  it("bounds and strictly validates author relation request bodies", async () => {
    const author=await register("author-relation-validation@example.test");
    await grantAuthor(author);
    const one=await request("/api/author/lore","POST",{slug:"relation-validation-one",entry_type:"article",title:"One",body_markdown:"first"},author);
    const two=await request("/api/author/lore","POST",{slug:"relation-validation-two",entry_type:"article",title:"Two",body_markdown:"second"},author);
    const source=one.data.item.id,target=two.data.item.id;
    for (const body of [
      {to_entry_id:target,relation_type:"related",admin:true},
      {to_entry_id:{id:target},relation_type:"related"},
      {to_entry_id:target,relation_type:"related",description:42},
    ]) {
      const result=await request("/api/author/lore/"+source+"/relations","POST",body,author);
      expect(result.response.status).toBe(400);
      expect(result.data.error).toBe("invalid_relation_fields");
    }
    const oversized=await worker.fetch(new Request("https://diada.test/api/author/lore/"+source+"/relations",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"application/json"},
      body:JSON.stringify({to_entry_id:target,relation_type:"related",description:"x".repeat(16*1024)}),
    }),{DB,APP_ORIGIN:"https://diada.test"});
    expect(oversized.status).toBe(413);
    expect(await DB.prepare("SELECT id FROM entry_relations").first()).toBeNull();
    const valid=await request("/api/author/lore/"+source+"/relations","POST",{to_entry_id:target,relation_type:"related",description:"Valid edge"},author);
    expect(valid.response.status).toBe(201);
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM entry_relations").first<{count:number}>())!.count).toBe(1);
  });

  it("bounds author lore create and edit bodies and rejects non-string fields", async () => {
    const author = await register("author-body-limit@example.test");
    await grantAuthor(author);
    const oversizedCreate = await worker.fetch(new Request("https://diada.test/api/author/lore", {
      method: "POST", headers: { authorization: "Bearer " + author, "content-type": "application/json" },
      body: JSON.stringify({ slug: "oversized-entry", entry_type: "article", title: "Oversized", body_markdown: "x".repeat(128 * 1024) }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(oversizedCreate.status).toBe(413);
    expect(await DB.prepare("SELECT id FROM lore_entries WHERE slug='oversized-entry'").first()).toBeNull();

    const created = await request("/api/author/lore", "POST", {
      slug: "bounded-entry", entry_type: "article", title: "Bounded", body_markdown: "Original text",
    }, author);
    expect(created.response.status).toBe(201);
    const entryId = created.data.item.id;
    const oversizedEdit = await worker.fetch(new Request("https://diada.test/api/author/lore/" + entryId, {
      method: "PATCH", headers: { authorization: "Bearer " + author, "content-type": "application/json" },
      body: JSON.stringify({ body_markdown: "x".repeat(128 * 1024) }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(oversizedEdit.status).toBe(413);
    const invalidType = await request("/api/author/lore/" + entryId, "PATCH", { title: { injected: true } }, author);
    expect(invalidType.response.status).toBe(400);
    expect((await request("/api/author/lore/" + entryId, "GET", undefined, author)).data.item.title).toBe("Bounded");
  });

  it("rejects malformed author content and slug conflicts", async () => {
    const author = await register("author-validation@example.test");
    await grantAuthor(author);
    const invalid = await request("/api/author/lore", "POST", {slug:"Bad slug!",entry_type:"article",title:"Nope",body_markdown:""}, author);
    expect(invalid.response.status).toBe(400);
    await request("/api/author/lore", "POST", {slug:"same-slug",entry_type:"article",title:"One",body_markdown:"body"}, author);
    const conflict = await request("/api/author/lore", "POST", {slug:"same-slug",entry_type:"article",title:"Two",body_markdown:"body"}, author);
    expect(conflict.response.status).toBe(409);
  });
});
  
  it("rejects unknown and non-string authentication payload fields", async () => {
    const registration = await worker.fetch(new Request("https://diada.test/api/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "strict-fields@example.test", password: "A-secure-test-password-123", role: "author" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(registration.status).toBe(400);
    expect(await registration.json()).toMatchObject({ error: "invalid_registration_fields" });
    const invalidType = await worker.fetch(new Request("https://diada.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: {}, password: "secret" }),
    }), { DB, APP_ORIGIN: "https://diada.test" });
    expect(invalidType.status).toBe(400);
    expect(await invalidType.json()).toMatchObject({ error: "invalid_login_fields" });
  });

  it("rejects oversized registration and login bodies before parsing", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(16 * 1024 + 1),
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: "request_too_large" });
    }
  });

  it("returns a client error for malformed JSON on registration and login", async () => {
    for (const path of ["/api/auth/register", "/api/auth/login"]) {
      const response = await worker.fetch(new Request("https://diada.test" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{malformed",
      }), { DB, APP_ORIGIN: "https://diada.test" });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_json" });
    }
  });



describe("Authentication throttling", () => {
  it("blocks repeated login attempts from one client after the configured threshold", async () => {
    const headers = { "cf-connecting-ip": "198.51.100.77" };
    for (let attempt = 1; attempt <= 11; attempt++) {
      const result = await request("/api/auth/login", "POST", {
        email: "not-found@example.test", password: "A-secure-test-password-123",
      }, undefined, headers);
      expect(result.response.status).toBe(401);
    }
    const blocked = await request("/api/auth/login", "POST", {
      email: "not-found@example.test", password: "A-secure-test-password-123",
    }, undefined, headers);
    expect(blocked.response.status).toBe(429);
    expect(blocked.data.error).toBe("too_many_attempts");
    const stillBlocked = await request("/api/auth/register", "POST", {
      email: "blocked-register@example.test", password: "A-secure-test-password-123",
    }, undefined, headers);
    expect(stillBlocked.response.status).toBe(429);
    expect(stillBlocked.data.error).toBe("too_many_attempts");
  });
});


describe("Login credential bounds", () => {
  it("rejects oversized email and password values before password verification", async () => {
    for (const payload of [
      { email: "e".repeat(255) + "@example.test", password: "A-secure-test-password-123" },
      { email: "missing@example.test", password: "p".repeat(129) },
    ]) {
      const response = await request("/api/auth/login", "POST", payload);
      expect(response.response.status).toBe(401);
      expect(response.data.error).toBe("invalid_credentials");
    }
  });
});


describe("browser cookie sessions", () => {
  it("issues HttpOnly cookie, accepts it for account routes, and clears it on logout", async () => {
    const { response, data } = await request("/api/auth/register", "POST", {
      email: "cookie-reader@example.com",
      password: "A-secure-test-password-123",
      display_name: "Cookie Reader",
    }, undefined, { origin:"https://diada.test", "x-diada-session":"cookie" });
    expect(response.status).toBe(200);
    expect(data.access_token).toBeUndefined();
    expect(data.token_type).toBe("Cookie");
    const setCookie = response.headers.get("set-cookie") || "";
    expect(setCookie).toContain("diada_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=None");
    const token = setCookie.match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();
    const me = await request("/api/auth/me", "GET", undefined, undefined, { cookie:`diada_session=${token}`, origin:"https://diada.test" });
    expect(me.response.status).toBe(200);
    expect(me.data.user.email).toBe("cookie-reader@example.com");
    const logout = await request("/api/auth/logout", "POST", {}, undefined, {
      cookie:`diada_session=${token}`, origin:"https://diada.test", "x-diada-session":"cookie",
    });
    expect(logout.response.status).toBe(200);
    expect(logout.response.headers.get("set-cookie")).toContain("Max-Age=0");
    const afterLogout = await request("/api/auth/me", "GET", undefined, undefined, { cookie:`diada_session=${token}`, origin:"https://diada.test" });
    expect(afterLogout.response.status).toBe(401);
  });

  it("rejects cookie-authenticated state changes without the trusted origin marker", async () => {
    const token = await register("cookie-csrf@example.com");
    const rejected = await request("/api/account/preferences", "PATCH", { theme:"light" }, undefined, {
      cookie:`diada_session=${token}`, origin:"https://attacker.example",
    });
    expect(rejected.response.status).toBe(403);
    expect(rejected.data.error).toBe("csrf_origin_rejected");
  });
});


describe("Author media API", () => {
  async function grantAuthor(token: string) {
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("blocks reader accounts from media upload and delete operations", async () => {
    const reader=await register("media-write-reader@example.test");
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+reader,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(403);
    expect((await DB.prepare("SELECT COUNT(*) AS count FROM media_assets").first<{count:number}>())!.count).toBe(0);
    expect((await MEDIA.list()).objects).toHaveLength(0);

    const deleteResponse=await request("/api/author/media/med_nonexistent","DELETE",undefined,reader);
    expect(deleteResponse.response.status).toBe(403);
    expect(deleteResponse.data.error).toBe("forbidden");
  });

  it("accepts only validated raster images from authors and keeps attached draft media private", async () => {
    const reader=await register("media-reader@example.test");
    const author=await register("media-author@example.test");
    await grantAuthor(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-draft",entry_type:"article",title:"Media draft",body_markdown:"Draft body"},author);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01,0x02,0x03]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png","x-media-filename":"world-map.png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const data=await upload.json() as any;
    expect(data.item).toMatchObject({entry_id:entryId,mime_type:"image/png",filename:"world-map.png",size_bytes:11});
    expect((await request("/api/author/media?entry_id="+entryId,"GET",undefined,author)).data.count).toBe(1);
    const denied=await worker.fetch(new Request("https://diada.test/api/media/"+data.item.id,{headers:{authorization:"Bearer "+reader}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(denied.status).toBe(404);
    const authorRead=await worker.fetch(new Request("https://diada.test/api/media/"+data.item.id,{headers:{authorization:"Bearer "+author}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(authorRead.status).toBe(200);
    expect(authorRead.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await authorRead.arrayBuffer())).toEqual(png);
    const bad=await worker.fetch(new Request("https://diada.test/api/author/media",{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:Uint8Array.from([1,2,3])}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(bad.status).toBe(400);
    const oversized=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},
      body:new Uint8Array(5*1024*1024+1),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(oversized.status).toBe(413);
    expect((await MEDIA.list()).objects).toHaveLength(1);
    const svg=await worker.fetch(new Request("https://diada.test/api/author/media",{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/svg+xml"},body:"<svg/>"}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(svg.status).toBe(415);
  });

  it("publishes attached media only with public canon and allows author deletion with audit", async () => {
    const author=await register("media-publish-author@example.test");
    await grantAuthor(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-public-entry",entry_type:"article",title:"Media entry",body_markdown:"Text"},author);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    const media=(await upload.json() as any).item.id;
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    expect((await request("/api/author/lore/"+entryId+"/publish","POST",{},author)).response.status).toBe(200);
    const publicRead=await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(publicRead.status).toBe(200);
    expect(publicRead.headers.get("cache-control")).toContain("public");
    expect((await request("/api/author/media/"+media,"DELETE",undefined,author)).response.status).toBe(200);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+media),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE target_id=?").bind(media).first<{count:number}>();
    expect(audit!.count).toBe(2);
    const metadata=await DB.prepare("SELECT id FROM media_assets WHERE id=?").bind(media).first();
    expect(metadata).toBeNull();
    const objects=await MEDIA.list();
    expect(objects.objects).toHaveLength(0);
  });

  it("rejects content-type and file-signature mismatches without persisting media", async () => {
    const author=await register("media-mismatch-author@example.test");
    await grantAuthor(author);
    const fakePng=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const mismatch=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/jpeg"},body:fakePng,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json() as any).error).toBe("media_signature_mismatch");
    const unsupported=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"application/octet-stream"},body:fakePng,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(unsupported.status).toBe(415);
    const metadata=await DB.prepare("SELECT COUNT(*) AS count FROM media_assets").first<{count:number}>();
    const audit=await DB.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action='media.upload'").first<{count:number}>();
    expect(metadata!.count).toBe(0);
    expect(audit!.count).toBe(0);
    expect((await MEDIA.list()).objects).toHaveLength(0);
  });

  it("writes upload metadata and audit together in the successful path", async () => {
    const author=await register("media-audit-author@example.test");
    await grantAuthor(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const data=await upload.json() as any;
    const metadata=await DB.prepare("SELECT id,storage_key FROM media_assets WHERE id=?").bind(data.item.id).first<{id:string;storage_key:string}>();
    expect(metadata).toBeTruthy();
    const audit=await DB.prepare("SELECT action FROM audit_log WHERE target_id=?").bind(data.item.id).first<{action:string}>();
    expect(audit?.action).toBe("media.upload");
    expect((await MEDIA.get(metadata!.storage_key))?.size).toBe(png.length);
  });

  it("preserves media metadata and blob when the delete audit transaction fails", async () => {
    const author=await register("media-delete-failure@example.test");
    await grantAuthor(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const mediaId=(await upload.json() as any).item.id;
    const metadata=await DB.prepare("SELECT storage_key FROM media_assets WHERE id=?").bind(mediaId).first<{storage_key:string}>();
    expect(metadata).toBeTruthy();

    await DB.prepare("CREATE TRIGGER reject_media_delete_audit BEFORE INSERT ON audit_log WHEN NEW.action='media.delete' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const deletion=await request("/api/author/media/"+mediaId,"DELETE",undefined,author);
      expect(deletion.response.status).toBe(500);
      expect(deletion.data.error).toBe("media_metadata_delete_failed");
      expect(await DB.prepare("SELECT id FROM media_assets WHERE id=?").bind(mediaId).first()).toBeTruthy();
      expect((await MEDIA.get(metadata!.storage_key))?.size).toBe(png.length);
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_media_delete_audit").run();
    }
  });

});


describe("Media upload rollback when audit logging fails", () => {
  it("removes the blob and metadata if the upload audit insert fails", async () => {
    const author=await register("media-upload-audit-failure@example.test");
    const me=await request("/api/auth/me","GET",undefined,author);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    await DB.prepare("CREATE TRIGGER reject_media_upload_audit BEFORE INSERT ON audit_log WHEN NEW.action='media.upload' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    try {
      const response=await worker.fetch(new Request("https://diada.test/api/author/media",{
        method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
      }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
      expect(response.status).toBe(500);
      expect(await DB.prepare("SELECT id FROM media_assets").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='media.upload'").first()).toBeNull();
      const objects=await MEDIA.list();
      expect(objects.objects).toHaveLength(0);
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_media_upload_audit").run();
    }
  });
});


describe("Media visibility revocation", () => {
  it("stops serving attached media publicly as soon as its lore entry is unpublished", async () => {
    const author=await register("media-revoke-author@example.test");
    await grantAuthorForMedia(author);
    const draft=await request("/api/author/lore","POST",{slug:"media-revoke-entry",entry_type:"article",title:"Visibility test",body_markdown:"Text"},author);
    expect(draft.response.status).toBe(201);
    const entryId=draft.data.item.id;
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media?entry_id="+entryId,{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const mediaId=(await upload.json() as any).item.id;
    expect((await request("/api/author/lore/"+entryId+"/publish","POST",{},author)).response.status).toBe(200);
    const publicMedia=await worker.fetch(new Request("https://diada.test/api/media/"+mediaId,{headers:{origin:"https://diada.test"}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(publicMedia.status).toBe(200);
    expect(publicMedia.headers.get("cache-control")).toBe("public, max-age=300");
    expect(publicMedia.headers.get("access-control-allow-origin")).toBe("https://diada.test");
    expect(publicMedia.headers.get("access-control-allow-credentials")).toBe("true");
    expect((await request("/api/author/lore/"+entryId+"/unpublish","POST",{},author)).response.status).toBe(200);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+mediaId),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(404);
    expect((await worker.fetch(new Request("https://diada.test/api/media/"+mediaId,{headers:{authorization:"Bearer "+author}}),{DB,MEDIA,APP_ORIGIN:"https://diada.test"})).status).toBe(200);
  });

  async function grantAuthorForMedia(token: string) {
    const me=await request("/api/auth/me","GET",undefined,token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
  }

  it("keeps media metadata listing behind author access and never exposes storage keys", async () => {
    const reader=await register("media-list-reader@example.test");
    const author=await register("media-list-author@example.test");
    await grantAuthorForMedia(author);
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x01]);
    const upload=await worker.fetch(new Request("https://diada.test/api/author/media",{
      method:"POST",headers:{authorization:"Bearer "+author,"content-type":"image/png","x-media-filename":"private.png"},body:png,
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(upload.status).toBe(201);
    const item=(await upload.json() as any).item;
    const readerList=await request("/api/author/media","GET",undefined,reader);
    expect(readerList.response.status).toBe(403);
    const authorList=await request("/api/author/media","GET",undefined,author);
    expect(authorList.response.status).toBe(200);
    expect(authorList.data.items).toHaveLength(1);
    expect(authorList.data.items[0]).toMatchObject({id:item.id,filename:"private.png",mime_type:"image/png"});
    expect(authorList.data.items[0].storage_key).toBeUndefined();
  });
});


describe("Lore relation audit atomicity", () => {
  async function authorToken(email: string) {
    const token = await register(email);
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    return token;
  }

  it("rolls back relation creation when audit insertion fails", async () => {
    const author = await authorToken("relation-create-audit@example.test");
    await seedLore("relation-source");
    await seedLore("relation-target");
    await DB.prepare("CREATE TRIGGER reject_relation_create_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.relation.create' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/relation-source/relations", "POST", {
        to_entry_id: "relation-target", relation_type: "related_to",
      }, author);
      expect(result.response.status).toBe(409);
      expect(await DB.prepare("SELECT id FROM entry_relations").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.relation.create'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_relation_create_audit").run();
    }
  });

  it("preserves relation when audit insertion fails during deletion", async () => {
    const author = await authorToken("relation-delete-audit@example.test");
    await seedLore("relation-delete-source");
    await seedLore("relation-delete-target");
    const created = await request("/api/author/lore/relation-delete-source/relations", "POST", {
      to_entry_id: "relation-delete-target", relation_type: "related_to",
    }, author);
    expect(created.response.status).toBe(201);
    const relationId = created.data.item.id;
    await DB.prepare("CREATE TRIGGER reject_relation_delete_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.relation.delete' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/relations/" + relationId, "DELETE", undefined, author);
      expect(result.response.status).toBe(500);
      expect(await DB.prepare("SELECT id FROM entry_relations WHERE id=?").bind(relationId).first()).toBeTruthy();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.relation.delete'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_relation_delete_audit").run();
    }
  });
});


describe("Publish and unpublish audit atomicity", () => {
  async function authorToken(email: string) {
    const token = await register(email);
    const me = await request("/api/auth/me", "GET", undefined, token);
    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    return token;
  }

  it("keeps a draft private and creates no version if publish audit fails", async () => {
    const author = await authorToken("publish-audit-failure@example.test");
    await seedLore("publish-audit-entry", "private", "draft");
    await DB.prepare("CREATE TRIGGER reject_publish_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.publish' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/publish-audit-entry/publish", "POST", {}, author);
      expect(result.response.status).toBe(500);
      const entry = await DB.prepare("SELECT canon_status,visibility FROM lore_entries WHERE id='publish-audit-entry'").first<any>();
      expect(entry).toEqual({canon_status:"draft",visibility:"private"});
      expect(await DB.prepare("SELECT id FROM entry_versions WHERE entry_id='publish-audit-entry'").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.publish'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_publish_audit").run();
    }
  });

  it("keeps public visibility and creates no version if unpublish audit fails", async () => {
    const author = await authorToken("unpublish-audit-failure@example.test");
    await seedLore("unpublish-audit-entry", "public", "canon");
    await DB.prepare("CREATE TRIGGER reject_unpublish_audit BEFORE INSERT ON audit_log WHEN NEW.action='lore.unpublish' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END").run();
    try {
      const result = await request("/api/author/lore/unpublish-audit-entry/unpublish", "POST", {}, author);
      expect(result.response.status).toBe(500);
      const entry = await DB.prepare("SELECT canon_status,visibility FROM lore_entries WHERE id='unpublish-audit-entry'").first<any>();
      expect(entry).toEqual({canon_status:"canon",visibility:"public"});
      expect(await DB.prepare("SELECT id FROM entry_versions WHERE entry_id='unpublish-audit-entry'").first()).toBeNull();
      expect(await DB.prepare("SELECT id FROM audit_log WHERE action='lore.unpublish'").first()).toBeNull();
    } finally {
      await DB.prepare("DROP TRIGGER IF EXISTS reject_unpublish_audit").run();
    }
  });
});


describe("Account suspension enforcement", () => {
  it("invalidates existing sessions across reader and author endpoints when an account is suspended", async () => {
    const token = await register("suspended-session@example.test");
    const me = await request("/api/auth/me", "GET", undefined, token);
    expect(me.response.status).toBe(200);

    await DB.prepare("UPDATE users SET account_status='suspended' WHERE id=?").bind(me.data.user.id).run();

    const loginAfterSuspension = await request("/api/auth/login", "POST", { email: "suspended-session@example.test", password: "A-secure-test-password-123" });
    expect(loginAfterSuspension.response.status).toBe(401);
    expect(loginAfterSuspension.data.error).toBe("invalid_credentials");
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id=?").bind(me.data.user.id).first<{count:number}>()).toMatchObject({count:1});

    const current = await request("/api/auth/me", "GET", undefined, token);
    expect(current.response.status).toBe(401);
    expect(current.data.error).toBe("unauthorized");

    const progress = await request("/api/account/reading-progress", "GET", undefined, token);
    expect(progress.response.status).toBe(401);
    expect(progress.data.error).toBe("unauthorized");

    const authorList = await request("/api/author/lore", "GET", undefined, token);
    expect(authorList.response.status).toBe(401);
    expect(authorList.data.error).toBe("unauthorized");
  });
});


describe("Editorial role revocation enforcement", () => {
  it("removes author API access from an existing reader session when the role is revoked", async () => {
    const token = await register("role-revocation-session@example.test");
    const me = await request("/api/auth/me", "GET", undefined, token);
    expect(me.response.status).toBe(200);

    const beforeGrant = await request("/api/author/lore", "GET", undefined, token);
    expect(beforeGrant.response.status).toBe(403);

    await DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_author')").bind(me.data.user.id).run();
    const afterGrant = await request("/api/author/lore", "GET", undefined, token);
    expect(afterGrant.response.status).toBe(200);

    await DB.prepare("DELETE FROM user_roles WHERE user_id=? AND role_id='role_author'").bind(me.data.user.id).run();
    const afterRevoke = await request("/api/author/lore", "GET", undefined, token);
    expect(afterRevoke.response.status).toBe(403);
    expect(afterRevoke.data.error).toBe("forbidden");

    const readerSession = await request("/api/auth/me", "GET", undefined, token);
    expect(readerSession.response.status).toBe(200);
  });
});


describe("Logout session revocation", () => {
  it("revokes the bearer session immediately and prevents reuse", async () => {
    const token = await register("logout-revocation@example.test");
    const before = await request("/api/auth/me", "GET", undefined, token);
    expect(before.response.status).toBe(200);

    const logout = await request("/api/auth/logout", "POST", {}, token);
    expect(logout.response.status).toBe(200);

    const after = await request("/api/auth/me", "GET", undefined, token);
    expect(after.response.status).toBe(401);
    expect(after.data.error).toBe("unauthorized");
    const progress = await request("/api/account/reading-progress", "GET", undefined, token);
    expect(progress.response.status).toBe(401);
  });
});


describe("Cookie logout session revocation", () => {
  it("clears the browser cookie and revokes its server session", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-logout@example.test",password:"long-enough-password-123",display_name:"Cookie reader"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const setCookie=registration.headers.get("set-cookie")||"";
    const token=setCookie.match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=None");

    const me=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(me.status).toBe(200);

    const logout=await worker.fetch(new Request(origin+"/api/auth/logout",{
      method:"POST",
      headers:{cookie:"diada_session="+token,origin,"x-diada-session":"cookie","content-type":"application/json"},
      body:"{}",
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(logout.status).toBe(200);
    const cleared=logout.headers.get("set-cookie")||"";
    expect(cleared).toContain("diada_session=");
    expect(cleared).toContain("Max-Age=0");

    const reused=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(reused.status).toBe(401);
  });
});


describe("Cookie CSRF marker enforcement", () => {
  it("rejects same-origin cookie writes without the explicit cookie-mode header", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-marker@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const token=(registration.headers.get("set-cookie")||"").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const rejected=await worker.fetch(new Request(origin+"/api/account/preferences",{
      method:"PATCH",
      headers:{"content-type":"application/json","cookie":"diada_session="+token,"origin":origin},
      body:JSON.stringify({theme:"light"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toMatchObject({error:"csrf_origin_rejected"});

    const unchanged=await worker.fetch(new Request(origin+"/api/account/preferences",{
      headers:{"cookie":"diada_session="+token,"origin":origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({preferences:{theme:"dark"}});
  });
});


describe("Expired session enforcement", () => {
  it("rejects expired bearer sessions on identity, reader, and author routes", async () => {
    const token=await register("expired-session@example.test");
    const me=await request("/api/auth/me","GET",undefined,token);
    expect(me.response.status).toBe(200);
    await DB.prepare("UPDATE sessions SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id=?").bind(me.data.user.id).run();

    for (const path of ["/api/auth/me","/api/account/preferences","/api/account/favorites","/api/account/reading-progress","/api/author/lore"]) {
      const result=await request(path,"GET",undefined,token);
      expect(result.response.status).toBe(401);
      expect(result.data.error).toBe("unauthorized");
    }
  });
});


describe("Expired cookie session enforcement", () => {
  it("rejects expired browser-cookie sessions on identity and mutation routes", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"expired-cookie-session@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const token=(registration.headers.get("set-cookie")||"").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const me=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(me.status).toBe(200);
    const user=await me.json() as {user:{id:string}};
    await DB.prepare("UPDATE sessions SET expires_at='2000-01-01T00:00:00.000Z' WHERE user_id=?").bind(user.user.id).run();

    const identity=await worker.fetch(new Request(origin+"/api/auth/me",{
      headers:{cookie:"diada_session="+token,origin},
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(identity.status).toBe(401);

    const mutation=await worker.fetch(new Request(origin+"/api/account/preferences",{
      method:"PATCH",
      headers:{"content-type":"application/json","cookie":"diada_session="+token,origin,"x-diada-session":"cookie"},
      body:JSON.stringify({theme:"light"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(mutation.status).toBe(401);
    expect(await mutation.json()).toMatchObject({error:"unauthorized"});

    const unchanged=await DB.prepare("SELECT theme FROM user_preferences WHERE user_id=?").bind(user.user.id).first<{theme:string}>();
    expect(unchanged).toEqual({theme:"dark"});
  });
});


describe("Session cookie scope and attributes", () => {
  it("limits the session cookie to API paths and prevents JavaScript access", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin,"x-diada-session":"cookie"},
      body:JSON.stringify({email:"cookie-scope@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    const cookie=registration.headers.get("set-cookie")||"";
    expect(cookie).toContain("Path=/api");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=None");
    expect(cookie).toContain("Max-Age=2592000");
    expect(cookie).not.toContain("Domain=");
  });

  it("does not issue a cookie session unless the explicit cookie mode is requested", async () => {
    const origin="https://diada.test";
    const registration=await worker.fetch(new Request(origin+"/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","origin":origin},
      body:JSON.stringify({email:"bearer-only-cookie@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:origin});
    expect(registration.status).toBe(200);
    expect(registration.headers.get("set-cookie")).toBeNull();
    expect((await registration.json()).access_token).toBeTruthy();
  });
});


describe("Login throttling", () => {
  it("blocks repeated invalid password attempts for the same client", async () => {
    const email="rate-limit-reader@example.test";
    await register(email);
    const wrongPassword="Wrong-password-for-rate-limit-test";
    let last:any;
    for(let i=0;i<11;i++){
      last=await request("/api/auth/login","POST",{email,password:wrongPassword});
    }
    expect(last.response.status).toBe(429);
    expect(last.data.error).toBe("too_many_attempts");

    const valid=await request("/api/auth/login","POST",{email,password:"A-secure-test-password-123"});
    expect(valid.response.status).toBe(429);
    expect(valid.data.error).toBe("too_many_attempts");
  });
});


describe("Authentication rate limiting", () => {
  it("limits repeated login attempts by client IP and returns 429 at the threshold", async () => {
    const ip="198.51.100.77";
    for (let attempt=1; attempt<=11; attempt++) {
      const response=await worker.fetch(new Request("https://diada.test/api/auth/login",{
        method:"POST",
        headers:{"content-type":"application/json","cf-connecting-ip":ip},
        body:"{",
      }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
      expect(response.status).toBe(400);
    }

    const limited=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:"{",
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({error:"too_many_attempts"});
  });
});


describe("Shared authentication rate limit", () => {
  it("blocks registration when the client's login attempt counter is already at threshold", async () => {
    const ip="198.51.100.91";
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip)));
    const keyHash=btoa(String.fromCharCode(...digest)).replace(/[+]/g,"-").replace(/[\\/]/g,"_").replace(/=+$/g,"");
    await DB.prepare("INSERT INTO auth_rate_limits(key_hash,attempt_count,window_started_at,blocked_until) VALUES(?,11,?,NULL)")
      .bind(keyHash,new Date().toISOString()).run();

    const registration=await worker.fetch(new Request("https://diada.test/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email:"shared-auth-rate-limit@example.test",password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(registration.status).toBe(429);
    expect(await registration.json()).toMatchObject({error:"too_many_attempts"});
    expect(await DB.prepare("SELECT id FROM users WHERE email='shared-auth-rate-limit@example.test'").first()).toBeNull();
  });
});


describe("Authentication rate limit window reset", () => {
  it("clears an expired attempt window and permits a fresh bounded request", async () => {
    const ip="198.51.100.78";
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip)));
    const keyHash=btoa(String.fromCharCode(...digest)).replace(/[+]/g,"-").replace(/[\/]/g,"_").replace(/=+$/g,"");
    await DB.prepare("INSERT INTO auth_rate_limits(key_hash,attempt_count,window_started_at,blocked_until) VALUES(?,12,?,?)")
      .bind(keyHash,new Date(Date.now()-20*60_000).toISOString(),new Date(Date.now()-1).toISOString()).run();

    const response=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:"{",
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(response.status).toBe(400);

    const row=await DB.prepare("SELECT attempt_count,blocked_until FROM auth_rate_limits WHERE key_hash=?").bind(keyHash).first<{attempt_count:number;blocked_until:string|null}>();
    expect(row).toMatchObject({attempt_count:1,blocked_until:null});
  });
});


describe("Authentication rate limit recovery", () => {
  it("allows login again after the configured block window expires", async () => {
    const ip="198.51.100.109";
    const email="rate-limit-recovery@example.test";
    const registration=await worker.fetch(new Request("https://diada.test/api/auth/register",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(registration.status).toBe(200);

    for(let attempt=1;attempt<=11;attempt++){
      const failed=await worker.fetch(new Request("https://diada.test/api/auth/login",{
        method:"POST",
        headers:{"content-type":"application/json","cf-connecting-ip":ip},
        body:JSON.stringify({email,password:"Wrong-password-for-recovery-test"}),
      }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
      expect(failed.status).toBe(401);
    }
    const blocked=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(blocked.status).toBe(429);

    const keyHash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("diada-auth:"+ip));
    const key= btoa(String.fromCharCode(...new Uint8Array(keyHash))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
    await DB.prepare("UPDATE auth_rate_limits SET blocked_until='2000-01-01T00:00:00.000Z',window_started_at='2000-01-01T00:00:00.000Z' WHERE key_hash=?").bind(key).run();

    const recovered=await worker.fetch(new Request("https://diada.test/api/auth/login",{
      method:"POST",
      headers:{"content-type":"application/json","cf-connecting-ip":ip},
      body:JSON.stringify({email,password:"A-secure-test-password-123"}),
    }),{DB,MEDIA,APP_ORIGIN:"https://diada.test"});
    expect(recovered.status).toBe(200);
  });
});
