import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import worker from "../src/index";

const origin = "https://diada.test";
const attacker = "https://attacker.example";
const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test worker'); } }",
  compatibilityDate: "2026-12-30",
  d1Databases: { DB: "diada-cookie-csrf-test" },
});
let DB: D1Database;

async function executeSqlStatements(sql: string) {
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await DB.prepare(statement).run();
  }
}

beforeAll(async () => {
  DB = await mf.getD1Database("DB");
  const schema = await readFile(new URL("../schema/0001_initial.sql", import.meta.url), "utf8");
  const authLimits = await readFile(new URL("../schema/0002_auth_rate_limits.sql", import.meta.url), "utf8");
  await executeSqlStatements(schema.replace(/^PRAGMA foreign_keys = ON;\s*/m, ""));
  await executeSqlStatements(authLimits);
});

beforeEach(async () => {
  await executeSqlStatements("DELETE FROM audit_log; DELETE FROM sessions; DELETE FROM user_preferences; DELETE FROM user_credentials; DELETE FROM user_roles; DELETE FROM users; DELETE FROM auth_rate_limits;");
});

afterAll(async () => {
  await mf.dispose();
});

describe("Cookie CSRF origin enforcement", () => {
  it("rejects cookie writes with foreign or missing origin and missing cookie-mode marker", async () => {
    const registration = await worker.fetch(new Request(origin + "/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "x-diada-session": "cookie" },
      body: JSON.stringify({ email: "csrf-check@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: origin });
    expect(registration.status).toBe(200);
    const token = (registration.headers.get("set-cookie") || "").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const attacks = [
      { origin: attacker, "x-diada-session": "cookie" },
      { "x-diada-session": "cookie" },
      { origin, "x-diada-session": "wrong" },
    ];
    for (const headers of attacks) {
      const rejected = await worker.fetch(new Request(origin + "/api/account/preferences", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: "diada_session=" + token,
          ...headers,
        },
        body: JSON.stringify({ theme: "light" }),
      }), { DB, APP_ORIGIN: origin });
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({ error: "csrf_origin_rejected" });
    }

    const unchanged = await worker.fetch(new Request(origin + "/api/account/preferences", {
      headers: { cookie: "diada_session=" + token, origin },
    }), { DB, APP_ORIGIN: origin });
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ preferences: { theme: "dark" } });
  });

  it("applies cookie CSRF checks consistently to logout, reader mutations, and author writes", async () => {
    const registration = await worker.fetch(new Request(origin + "/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "x-diada-session": "cookie" },
      body: JSON.stringify({ email: "csrf-all-writes@example.test", password: "A-secure-test-password-123" }),
    }), { DB, APP_ORIGIN: origin });
    expect(registration.status).toBe(200);
    const token = (registration.headers.get("set-cookie") || "").match(/diada_session=([A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeTruthy();

    const writes = [
      ["/api/auth/logout", "POST", {}],
      ["/api/account/preferences", "PATCH", { theme: "light" }],
      ["/api/account/favorites/not-an-entry", "PUT", {}],
      ["/api/author/lore", "POST", { slug: "csrf-draft", entry_type: "article", title: "CSRF draft", body_markdown: "text" }],
    ] as const;
    for (const [path, method, body] of writes) {
      const rejected = await worker.fetch(new Request(origin + path, {
        method,
        headers: { "content-type": "application/json", cookie: "diada_session=" + token, origin },
        body: JSON.stringify(body),
      }), { DB, APP_ORIGIN: origin });
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({ error: "csrf_origin_rejected" });
    }

    expect(await DB.prepare("SELECT COUNT(*) AS count FROM lore_entries").first<{ count: number }>()).toMatchObject({ count: 0 });
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM favorites").first<{ count: number }>()).toMatchObject({ count: 0 });
    expect(await DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>()).toMatchObject({ count: 0 });
    const preferences = await worker.fetch(new Request(origin + "/api/account/preferences", {
      headers: { cookie: "diada_session=" + token, origin },
    }), { DB, APP_ORIGIN: origin });
    expect(await preferences.json()).toMatchObject({ preferences: { theme: "dark" } });
    const me = await worker.fetch(new Request(origin + "/api/auth/me", {
      headers: { cookie: "diada_session=" + token, origin },
    }), { DB, APP_ORIGIN: origin });
    expect(me.status).toBe(200);
  });

});
