import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";
import worker from "../src/index";

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test worker'); } }",
  compatibilityDate: "2026-12-30",
  d1Databases: { DB: "diada-media-auth-test" },
  r2Buckets: { MEDIA: "diada-media-auth-test" },
});
let DB: D1Database;
let MEDIA: R2Bucket;

async function executeSqlStatements(sql: string) {
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await DB.prepare(statement).run();
  }
}

beforeAll(async () => {
  DB = await mf.getD1Database("DB");
  MEDIA = await mf.getR2Bucket("MEDIA");
  const schema = await readFile(new URL("../schema/0001_initial.sql", import.meta.url), "utf8");
  const authLimits = await readFile(new URL("../schema/0002_auth_rate_limits.sql", import.meta.url), "utf8");
  await executeSqlStatements(schema.replace(/^PRAGMA foreign_keys = ON;\\s*/m, ""));
  await executeSqlStatements(authLimits);
});

beforeEach(async () => {
  const objects = await MEDIA.list();
  if (objects.objects.length) await MEDIA.delete(objects.objects.map((object) => object.key));
  await executeSqlStatements("DELETE FROM audit_log; DELETE FROM media_assets; DELETE FROM sessions; DELETE FROM user_credentials; DELETE FROM user_roles; DELETE FROM users; DELETE FROM auth_rate_limits;");
});

afterAll(async () => {
  await mf.dispose();
});

describe("Unauthenticated media write access", () => {
  it("rejects upload and delete requests without a session and leaves storage unchanged", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const upload = await worker.fetch(new Request("https://diada.test/api/author/media", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: png,
    }), { DB, MEDIA, APP_ORIGIN: "https://diada.test" });
    expect(upload.status).toBe(401);
    expect((await upload.json() as any).error).toBe("unauthorized");

    const deletion = await worker.fetch(new Request("https://diada.test/api/author/media/nonexistent-media", {
      method: "DELETE",
    }), { DB, MEDIA, APP_ORIGIN: "https://diada.test" });
    expect(deletion.status).toBe(401);
    expect((await deletion.json() as any).error).toBe("unauthorized");

    expect(await DB.prepare("SELECT id FROM media_assets").first()).toBeNull();
    expect((await MEDIA.list()).objects).toHaveLength(0);
    expect(await DB.prepare("SELECT id FROM audit_log").first()).toBeNull();
  });
});
