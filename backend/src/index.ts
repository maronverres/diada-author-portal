export interface Env { DB: D1Database; APP_ORIGIN?: string; }

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin");
  if (origin && env.APP_ORIGIN && origin === env.APP_ORIGIN) {
    return { "access-control-allow-origin": env.APP_ORIGIN, "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, authorization", "access-control-allow-credentials": "true", "vary": "Origin" };
  }
  return {};
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (url.pathname === "/api/health" && request.method === "GET")
      return json({ ok: true, service: "diada-api", stage: "foundation" }, 200, cors);

    // Readers can only retrieve entries explicitly published as public canon.
    if (url.pathname === "/api/lore" && request.method === "GET") {
      const type = url.searchParams.get("type");
      const q = url.searchParams.get("q");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 30), 1), 100);
      let sql = "SELECT id,slug,entry_type,title,summary,body_markdown,canon_status,published_at,updated_at FROM lore_entries WHERE visibility='public' AND canon_status='canon' AND deleted_at IS NULL";
      const bindings: (string | number)[] = [];
      if (type) { sql += " AND entry_type = ?"; bindings.push(type); }
      if (q) { sql += " AND (title LIKE ? OR summary LIKE ? OR body_markdown LIKE ?)"; const term = "%" + q.slice(0,100) + "%"; bindings.push(term,term,term); }
      sql += " ORDER BY updated_at DESC LIMIT ?"; bindings.push(limit);
      const result = await env.DB.prepare(sql).bind(...bindings).all();
      return json({ items: result.results, count: result.results.length }, 200, cors);
    }

    const match = url.pathname.match(/^\/api\/lore\/([a-zA-Z0-9_-]+)$/);
    if (match && request.method === "GET") {
      const item = await env.DB.prepare("SELECT id,slug,entry_type,title,summary,body_markdown,canon_status,published_at,updated_at FROM lore_entries WHERE (id=? OR slug=?) AND visibility='public' AND canon_status='canon' AND deleted_at IS NULL LIMIT 1").bind(match[1],match[1]).first();
      return item ? json(item,200,cors) : json({ error: "not_found" },404,cors);
    }

    // Auth/admin routes intentionally stay disabled until real auth and role checks exist.
    if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/api/admin"))
      return json({ error: "not_implemented", message: "Protected routes are not enabled in this foundation build." },501,cors);

    return json({ error: "not_found" },404,cors);
  },
};
