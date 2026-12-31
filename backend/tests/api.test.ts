import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import worker from "../src/index";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test worker'); } }",
  compatibilityDate: "2026-12-30",
  d1Databases: { DB: "diada-test" },
});
let DB: D1Database;

async function executeSqlStatements(sql: string) {
  // D1 exec's script parser can mishandle migration text in this Miniflare setup.
  // Run each semicolon-delimited statement separately through the prepared-statement API.
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await DB.prepare(statement).run();
  }
}

async function request(path: string, method = "GET", body?: unknown, token?: string) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const req = new Request(`https://diada.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await worker.fetch(req, { DB, APP_ORIGIN: "https://diada.test" });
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
  const schema = await readFile(new URL("../schema/0001_initial.sql", import.meta.url), "utf8");
  const authLimits = await readFile(new URL("../schema/0002_auth_rate_limits.sql", import.meta.url), "utf8");
  const d1Schema = schema.replace(/^PRAGMA foreign_keys = ON;\s*/m, "");
  await executeSqlStatements(d1Schema);
  await executeSqlStatements(authLimits);
});

beforeEach(async () => {
  await executeSqlStatements("DELETE FROM sessions; DELETE FROM favorites; DELETE FROM reading_progress; DELETE FROM reading_history; DELETE FROM user_preferences; DELETE FROM user_credentials; DELETE FROM user_roles; DELETE FROM users; DELETE FROM lore_entries; DELETE FROM auth_rate_limits;");
});

afterAll(async () => {
  await mf.dispose();
});

describe("Diada reader API", () => {
  it("requires authentication for account endpoints", async () => {
    for (const path of ["/api/account/preferences", "/api/account/favorites", "/api/account/history", "/api/account/reading-progress"]) {
      const { response, data } = await request(path);
      expect(response.status).toBe(401);
      expect(data.error).toBe("unauthorized");
    }
  });

  it("registers reader-only accounts and returns a usable session", async () => {
    const token = await register("reader@example.test");
    const { response, data } = await request("/api/auth/me", "GET", undefined, token);
    expect(response.status).toBe(200);
    expect(data.user.roles).toEqual(["reader"]);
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
