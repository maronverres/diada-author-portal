export interface Env { DB: D1Database; MEDIA?: R2Bucket; APP_ORIGIN?: string; }

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

function isJsonRequest(request: Request): boolean {
  return (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase() === "application/json";
}

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin");
  if (origin && env.APP_ORIGIN && origin === env.APP_ORIGIN) {
    return { "access-control-allow-origin": env.APP_ORIGIN, "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, authorization, x-diada-session", "access-control-allow-credentials": "true", "vary": "Origin" };
  }
  return {};
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const unb64 = (value: string) => Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")), c => c.charCodeAt(0));
const randomBytes = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const sha256 = async (value: string) => b64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
const nowIso = () => new Date().toISOString();
const addMinutes = (mins: number) => new Date(Date.now() + mins * 60_000).toISOString();
const addDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const id = (prefix: string) => prefix + "_" + crypto.randomUUID().replace(/-/g,"");

async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function passwordHash(password: string): Promise<string> {
  const iterations = 120_000;
  const salt = randomBytes(16);
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256);
  return ["pbkdf2-sha256", iterations, b64(salt), b64(new Uint8Array(bits))].join("$");
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 500_000) return false;
  const salt = unb64(parts[2]);
  const expected = unb64(parts[3]);
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, 256));
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i=0;i<bits.length;i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}
function sessionToken(request: Request): string | null {
  const value = request.headers.get("Authorization") || "";
  const match = value.match(/^Bearer\s+([A-Za-z0-9_-]{32,})$/i);
  if (match) return match[1];
  const cookie = request.headers.get("Cookie") || "";
  const cookieMatch = cookie.match(/(?:^|;\s*)diada_session=([A-Za-z0-9_-]{32,})/);
  return cookieMatch ? cookieMatch[1] : null;
}
function cookieSession(request: Request): boolean {
  return !request.headers.get("Authorization") && /(?:^|;\s*)diada_session=/.test(request.headers.get("Cookie") || "");
}
function cookieGuard(request: Request, env: Env): boolean {
  if (!cookieSession(request) || ["GET","HEAD","OPTIONS"].includes(request.method)) return true;
  return Boolean(env.APP_ORIGIN && request.headers.get("Origin") === env.APP_ORIGIN && request.headers.get("X-Diada-Session") === "cookie");
}
function sessionCookie(token: string, maxAge = 30 * 24 * 60 * 60): string {
  return `diada_session=${token}; Path=/api; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None`;
}
async function currentUser(request: Request, env: Env) {
  const token = sessionToken(request);
  if (!token) return null;
  const tokenHash = await sha256(token);
  return env.DB.prepare(
    "SELECT u.id,u.email,u.display_name,u.account_status,s.id AS session_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.account_status='active' LIMIT 1"
  ).bind(tokenHash, nowIso()).first<{id:string;email:string;display_name:string|null;account_status:string;session_id:string}>();
}

async function hasEditorialAccess(env: Env, userId: string): Promise<boolean> {
  const role = await env.DB.prepare("SELECT 1 FROM user_roles WHERE user_id=? AND role_id IN ('role_author','role_master') LIMIT 1").bind(userId).first();
  return Boolean(role);
}
async function snapshotLore(env: Env, entry: {id:string;title:string;summary:string|null;body_markdown:string;canon_status:string;visibility:string}, actorId: string, note: string) {
  const row = await env.DB.prepare("SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM entry_versions WHERE entry_id=?").bind(entry.id).first<{next_version:number}>();
  await env.DB.prepare("INSERT INTO entry_versions(id,entry_id,version_number,title,summary,body_markdown,canon_status,visibility,changed_by,change_note) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .bind(id("ver"),entry.id,row?.next_version ?? 1,entry.title,entry.summary,entry.body_markdown,entry.canon_status,entry.visibility,actorId,note.slice(0,250)).run();
}
async function auditLore(env: Env, actorId: string, action: string, entryId: string, details?: unknown) {
  await env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
    .bind(id("aud"),actorId,action,"lore_entry",entryId,details ? JSON.stringify(details).slice(0,2000) : null).run();
}

async function issueSession(request: Request, env: Env, userId: string) {
  const token = b64(randomBytes(32));
  const tokenHash = await sha256(token);
  await env.DB.prepare("INSERT INTO sessions(id,user_id,token_hash,expires_at,user_agent) VALUES(?,?,?,?,?)")
    .bind(id("ses"), userId, tokenHash, addDays(30), request.headers.get("User-Agent")?.slice(0,250) || null).run();
  return token;
}
async function rateLimited(request: Request, env: Env): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await sha256("diada-auth:" + ip);
  const row = await env.DB.prepare("SELECT attempt_count,window_started_at,blocked_until FROM auth_rate_limits WHERE key_hash=?").bind(key).first<{attempt_count:number;window_started_at:string;blocked_until:string|null}>();
  const now = Date.now();
  if (row?.blocked_until && Date.parse(row.blocked_until) > now) return true;
  if (!row || now - Date.parse(row.window_started_at) > 15 * 60_000) {
    await env.DB.prepare("INSERT INTO auth_rate_limits(key_hash,attempt_count,window_started_at,blocked_until) VALUES(?,1,?,NULL) ON CONFLICT(key_hash) DO UPDATE SET attempt_count=1,window_started_at=excluded.window_started_at,blocked_until=NULL").bind(key,nowIso()).run();
    return false;
  }
  const count = row.attempt_count + 1;
  await env.DB.prepare("UPDATE auth_rate_limits SET attempt_count=?,blocked_until=? WHERE key_hash=?")
    .bind(count, count >= 12 ? addMinutes(15) : null, key).run();
  return count >= 12;
}
async function authResponse(request: Request, env: Env, user: {id:string;email:string;display_name:string|null}, cors: HeadersInit) {
  const token = await issueSession(request,env,user.id);
  const roles = await env.DB.prepare("SELECT r.role_key FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?").bind(user.id).all<{role_key:string}>();
  const profile = { id:user.id,email:user.email,display_name:user.display_name,roles:roles.results.map(r=>r.role_key) };
  if (request.headers.get("X-Diada-Session") === "cookie") {
    return json({ user:profile, token_type:"Cookie", expires_in:30*24*60*60 },200,{ ...cors, "set-cookie":sessionCookie(token) });
  }
  return json({ user:profile, access_token:token, token_type:"Bearer", expires_in:30*24*60*60 },200,cors);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!cookieGuard(request, env)) return json({ error:"csrf_origin_rejected" },403,cors);

    try {
      if (url.pathname === "/api/health" && request.method === "GET")
        return json({ ok: true, service: "diada-api", stage: "auth-foundation" }, 200, cors);

      if (url.pathname === "/api/auth/register" && request.method === "POST") {
        if (!isJsonRequest(request)) return json({error:"unsupported_media_type"},415,cors);
        if (await rateLimited(request,env)) return json({error:"too_many_attempts"},429,{...cors,"retry-after":"900"});
        let body: {email?:string;password?:string;display_name?:string};
        const rawBody = await readLimitedBody(request, 16 * 1024);
        if (rawBody === null) return json({error:"request_too_large"},413,cors);
        try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({error:"invalid_json"},400,cors); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({error:"invalid_json"},400,cors);
        if (Object.keys(body).some(key => !["email","password","display_name"].includes(key)) ||
            (body.email !== undefined && typeof body.email !== "string") ||
            (body.password !== undefined && typeof body.password !== "string") ||
            (body.display_name !== undefined && typeof body.display_name !== "string"))
          return json({error:"invalid_registration_fields"},400,cors);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const displayName = String(body.display_name || "").trim().slice(0,80) || null;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
          return json({error:"invalid_email"},400,cors);
        if (password.length < 12 || password.length > 128)
          return json({error:"weak_password",message:"Password must be 12-128 characters."},400,cors);
        const exists = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first();
        if (exists) return json({error:"account_exists"},409,cors);
        const userId = id("usr");
        const hash = await passwordHash(password);
        await env.DB.batch([
          env.DB.prepare("INSERT INTO users(id,email,display_name) VALUES(?,?,?)").bind(userId,email,displayName),
          env.DB.prepare("INSERT INTO user_credentials(user_id,password_hash) VALUES(?,?)").bind(userId,hash),
          env.DB.prepare("INSERT INTO user_roles(user_id,role_id) VALUES(?, 'role_reader')").bind(userId),
          env.DB.prepare("INSERT INTO user_preferences(user_id) VALUES(?)").bind(userId),
        ]);
        return authResponse(request,env,{id:userId,email,display_name:displayName},cors);
      }

      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        if (!isJsonRequest(request)) return json({error:"unsupported_media_type"},415,cors);
        if (await rateLimited(request,env)) return json({error:"too_many_attempts"},429,{...cors,"retry-after":"900"});
        let body: {email?:string;password?:string};
        const rawBody = await readLimitedBody(request, 16 * 1024);
        if (rawBody === null) return json({error:"request_too_large"},413,cors);
        try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({error:"invalid_json"},400,cors); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({error:"invalid_json"},400,cors);
        if (Object.keys(body).some(key => !["email","password"].includes(key)) ||
            (body.email !== undefined && typeof body.email !== "string") ||
            (body.password !== undefined && typeof body.password !== "string"))
          return json({error:"invalid_login_fields"},400,cors);
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        // Keep password verification cost bounded even for malformed login payloads.
        if (email.length > 254 || password.length > 128)
          return json({error:"invalid_credentials"},401,cors);
        const row = await env.DB.prepare("SELECT u.id,u.email,u.display_name,u.account_status,c.password_hash FROM users u JOIN user_credentials c ON c.user_id=u.id WHERE u.email=? LIMIT 1")
          .bind(email).first<{id:string;email:string;display_name:string|null;account_status:string;password_hash:string}>();
        // Always perform one PBKDF2 verification, even for unknown or inactive accounts,
        // so login responses do not reveal account existence through an obvious timing gap.
        const dummyHash = "pbkdf2-sha256$120000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        const passwordValid = await verifyPassword(password, row?.password_hash ?? dummyHash);
        if (!row || row.account_status !== "active" || !passwordValid)
          return json({error:"invalid_credentials"},401,cors);
        return authResponse(request,env,{id:row.id,email:row.email,display_name:row.display_name},cors);
      }

      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        const user = await currentUser(request,env);
        if (!user) return json({error:"unauthorized"},401,cors);
        const roles = await env.DB.prepare("SELECT r.role_key FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=?").bind(user.id).all<{role_key:string}>();
        return json({user:{id:user.id,email:user.email,display_name:user.display_name,roles:roles.results.map(r=>r.role_key)}},200,cors);
      }

      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        const token = sessionToken(request);
        if (token) await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL").bind(nowIso(),await sha256(token)).run();
        if (cookieSession(request)) return json({ok:true},200,{...cors,"set-cookie":sessionCookie("",0)});
        return json({ok:true},200,cors);
      }


      // Author content operations: elevated roles are checked server-side on every request.
      if (url.pathname.startsWith("/api/author/")) {
        const user = await currentUser(request, env);
        if (!user) return json({ error: "unauthorized" }, 401, cors);
        if (!(await hasEditorialAccess(env, user.id))) return json({ error: "forbidden" }, 403, cors);

        // Media upload and deletion are private author operations. R2 is optional until staging is provisioned.
        if (url.pathname === "/api/author/media" && request.method === "POST") {
          if (!env.MEDIA) return json({error:"media_storage_unavailable"},503,cors);
          const mime = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
          const formats: Record<string,{ext:string;signature:(bytes:Uint8Array)=>boolean}> = {
            "image/png": {ext:"png",signature:b=>b.length>=8&&b[0]===0x89&&b[1]===0x50&&b[2]===0x4e&&b[3]===0x47&&b[4]===0x0d&&b[5]===0x0a&&b[6]===0x1a&&b[7]===0x0a},
            "image/jpeg": {ext:"jpg",signature:b=>b.length>=3&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff},
            "image/webp": {ext:"webp",signature:b=>b.length>=12&&String.fromCharCode(...b.slice(0,4))==="RIFF"&&String.fromCharCode(...b.slice(8,12))==="WEBP"}
          };
          const format=formats[mime];
          if (!format) return json({error:"unsupported_media_type"},415,cors);
          const declared=Number(request.headers.get("Content-Length")||0);
          if (declared>5*1024*1024) return json({error:"media_too_large"},413,cors);
          const bytes=await readLimitedBody(request,5*1024*1024);
          if (bytes===null) return json({error:"media_too_large"},413,cors);
          if (!bytes.length) return json({error:"empty_media"},400,cors);
          if (!format.signature(bytes)) return json({error:"media_signature_mismatch"},400,cors);
          const entryId=(url.searchParams.get("entry_id")||"").trim()||null;
          if (entryId) {
            const entry=await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(entryId).first();
            if (!entry) return json({error:"entry_not_found"},404,cors);
          }
          const mediaId=id("med");
          const storageKey="media/"+mediaId+"."+format.ext;
          const filename=(request.headers.get("X-Media-Filename")||"image."+format.ext).replace(/[\/\r\n\0]/g,"_").slice(0,150)||"image."+format.ext;
          const mediaType=(url.searchParams.get("media_type")||"image").trim();
          if (!["image","map","diagram"].includes(mediaType)) return json({error:"invalid_media_type"},400,cors);
          await env.MEDIA.put(storageKey,bytes,{httpMetadata:{contentType:mime,cacheControl:"private, no-store"}});
          try {
            await env.DB.prepare("INSERT INTO media_assets(id,entry_id,media_type,storage_key,filename,mime_type,size_bytes,uploaded_by) VALUES(?,?,?,?,?,?,?,?)")
              .bind(mediaId,entryId,mediaType,storageKey,filename,mime,bytes.length,user.id).run();
          } catch {
            await env.MEDIA.delete(storageKey);
            return json({error:"media_metadata_failed"},500,cors);
          }
          try {
            await env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
              .bind(id("aud"),user.id,"media.upload","media_asset",mediaId,JSON.stringify({entry_id:entryId,mime_type:mime,size_bytes:bytes.length}).slice(0,2000)).run();
          } catch {
            // Compensate both stores if audit persistence fails after upload metadata.
            try { await env.DB.prepare("DELETE FROM media_assets WHERE id=?").bind(mediaId).run(); } catch {}
            try { await env.MEDIA.delete(storageKey); } catch {}
            return json({error:"media_audit_failed"},500,cors);
          }
          return json({ok:true,item:{id:mediaId,entry_id:entryId,media_type:mediaType,filename,mime_type:mime,size_bytes:bytes.length,alt_text:null,caption:null}},201,cors);
        }

        const mediaDeleteMatch=url.pathname.match(/^\/api\/author\/media\/([a-zA-Z0-9_-]+)$/);
        if (mediaDeleteMatch && request.method === "DELETE") {
          if (!env.MEDIA) return json({error:"media_storage_unavailable"},503,cors);
          const asset=await env.DB.prepare("SELECT id,storage_key,entry_id FROM media_assets WHERE id=?").bind(mediaDeleteMatch[1]).first<{id:string;storage_key:string;entry_id:string|null}>();
          if (!asset) return json({error:"not_found"},404,cors);
          // Persist audit and metadata removal atomically before deleting the blob.
          try {
            await env.DB.batch([
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
                .bind(id("aud"),user.id,"media.delete","media_asset",asset.id,JSON.stringify({entry_id:asset.entry_id}).slice(0,2000)),
              env.DB.prepare("DELETE FROM media_assets WHERE id=?").bind(asset.id),
            ]);
          } catch {
            return json({error:"media_metadata_delete_failed"},500,cors);
          }
          try {
            await env.MEDIA.delete(asset.storage_key);
          } catch {
            // The metadata is already removed; report storage cleanup failure for operators.
            return json({error:"media_storage_delete_failed"},500,cors);
          }
          return json({ok:true,id:asset.id},200,cors);
        }

        if (url.pathname === "/api/author/media" && request.method === "GET") {
          const entryId=(url.searchParams.get("entry_id")||"").trim();
          const result=entryId
            ? await env.DB.prepare("SELECT id,entry_id,media_type,filename,mime_type,size_bytes,alt_text,caption,uploaded_by,created_at FROM media_assets WHERE entry_id=? ORDER BY created_at DESC").bind(entryId).all()
            : await env.DB.prepare("SELECT id,entry_id,media_type,filename,mime_type,size_bytes,alt_text,caption,uploaded_by,created_at FROM media_assets ORDER BY created_at DESC LIMIT 100").all();
          return json({items:result.results,count:result.results.length},200,cors);
        }

        if (url.pathname === "/api/author/lore" && request.method === "GET") {
          const query = (url.searchParams.get("q") || "").trim().slice(0,120);
          const status = url.searchParams.get("status");
          const visibility = url.searchParams.get("visibility");
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50) || 50));
          const conditions = ["deleted_at IS NULL"];
          const params: (string|number)[] = [];
          if (query) { conditions.push("(title LIKE ? OR slug LIKE ?)"); params.push("%"+query+"%","%"+query+"%"); }
          if (status && ["canon","draft","hypothesis","legend","open_question"].includes(status)) { conditions.push("canon_status=?"); params.push(status); }
          if (visibility && ["private","unlisted","public"].includes(visibility)) { conditions.push("visibility=?"); params.push(visibility); }
          const result = await env.DB.prepare("SELECT id,slug,entry_type,title,summary,canon_status,visibility,created_by,updated_by,created_at,updated_at,published_at FROM lore_entries WHERE "+conditions.join(" AND ")+" ORDER BY updated_at DESC LIMIT ?")
            .bind(...params,limit).all();
          return json({items:result.results,count:result.results.length,limit},200,cors);
        }

        const relationsMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)\/relations$/);
        if (relationsMatch && request.method === "GET") {
          const entry = await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(relationsMatch[1]).first();
          if (!entry) return json({error:"not_found"},404,cors);
          const outgoing = await env.DB.prepare("SELECT r.id,r.from_entry_id,r.to_entry_id,r.relation_type,r.description,r.created_at,'outgoing' AS direction,l.id AS linked_entry_id,l.slug AS linked_slug,l.entry_type AS linked_type,l.title AS linked_title,l.canon_status AS linked_status,l.visibility AS linked_visibility FROM entry_relations r JOIN lore_entries l ON l.id=r.to_entry_id WHERE r.from_entry_id=? AND l.deleted_at IS NULL")
            .bind(relationsMatch[1]).all();
          const incoming = await env.DB.prepare("SELECT r.id,r.from_entry_id,r.to_entry_id,r.relation_type,r.description,r.created_at,'incoming' AS direction,l.id AS linked_entry_id,l.slug AS linked_slug,l.entry_type AS linked_type,l.title AS linked_title,l.canon_status AS linked_status,l.visibility AS linked_visibility FROM entry_relations r JOIN lore_entries l ON l.id=r.from_entry_id WHERE r.to_entry_id=? AND l.deleted_at IS NULL")
            .bind(relationsMatch[1]).all();
          const items = [...outgoing.results,...incoming.results].sort((a:any,b:any)=>String(b.created_at).localeCompare(String(a.created_at)));
          return json({items,count:items.length},200,cors);
        }

        if (relationsMatch && request.method === "POST") {
          const rawBody=await readLimitedBody(request,16*1024);
          if (rawBody===null) return json({error:"request_too_large"},413,cors);
          let body:{to_entry_id?:string;relation_type?:string;description?:string|null};
          try { body=JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({error:"invalid_json"},400,cors); }
          if (!body || typeof body!=="object" || Array.isArray(body) ||
              Object.keys(body).some(key=>![ "to_entry_id","relation_type","description" ].includes(key)) ||
              (body.to_entry_id!==undefined && typeof body.to_entry_id!=="string") ||
              (body.relation_type!==undefined && typeof body.relation_type!=="string") ||
              (body.description!==undefined && body.description!==null && typeof body.description!=="string"))
            return json({error:"invalid_relation_fields"},400,cors);
          const targetId=(body.to_entry_id||"").trim();
          const relationType=(body.relation_type||"").trim().toLowerCase();
          const description=body.description==null?null:body.description.trim().slice(0,1000);
          if (!targetId || targetId===relationsMatch[1] || !/^[a-z0-9_-]+$/.test(targetId) || !/^[a-z0-9_-]{1,60}$/.test(relationType))
            return json({error:"invalid_relation"},400,cors);
          const source=await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(relationsMatch[1]).first();
          const target=await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(targetId).first();
          if (!source || !target) return json({error:"not_found"},404,cors);
          const relationId=id("rel");
          try {
            // Keep the relationship and its audit event in one atomic D1 batch.
            await env.DB.batch([
              env.DB.prepare("INSERT INTO entry_relations(id,from_entry_id,to_entry_id,relation_type,description) VALUES(?,?,?,?,?)")
                .bind(relationId,relationsMatch[1],targetId,relationType,description),
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
                .bind(id("aud"),user.id,"lore.relation.create","lore_entry",relationsMatch[1],JSON.stringify({relation_id:relationId,target_entry_id:targetId,relation_type:relationType}).slice(0,2000))
            ]);
            return json({ok:true,item:{id:relationId,from_entry_id:relationsMatch[1],to_entry_id:targetId,relation_type:relationType,description}},201,cors);
          } catch { return json({error:"relation_conflict"},409,cors); }
        }

        const relationDeleteMatch=url.pathname.match(/^\/api\/author\/relations\/([a-zA-Z0-9_-]+)$/);
        if (relationDeleteMatch && request.method === "DELETE") {
          const relation=await env.DB.prepare("SELECT id,from_entry_id,to_entry_id,relation_type FROM entry_relations WHERE id=?").bind(relationDeleteMatch[1]).first<{id:string;from_entry_id:string;to_entry_id:string;relation_type:string}>();
          if (!relation) return json({error:"not_found"},404,cors);
          try {
            await env.DB.batch([
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
                .bind(id("aud"),user.id,"lore.relation.delete","lore_entry",relation.from_entry_id,JSON.stringify({relation_id:relation.id,target_entry_id:relation.to_entry_id,relation_type:relation.relation_type}).slice(0,2000)),
              env.DB.prepare("DELETE FROM entry_relations WHERE id=?").bind(relation.id)
            ]);
          } catch { return json({error:"relation_delete_failed"},500,cors); }
          return json({ok:true,id:relation.id},200,cors);
        }

        const authorEntryMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)$/);
        if (authorEntryMatch && request.method === "GET") {
          const entry = await env.DB.prepare("SELECT id,slug,entry_type,title,summary,body_markdown,canon_status,visibility,created_by,updated_by,created_at,updated_at,published_at FROM lore_entries WHERE id=? AND deleted_at IS NULL")
            .bind(authorEntryMatch[1]).first();
          if (!entry) return json({error:"not_found"},404,cors);
          return json({item:entry},200,cors);
        }

        if (url.pathname === "/api/author/lore" && request.method === "POST") {
          let body: { slug?:string; entry_type?:string; title?:string; summary?:string|null; body_markdown?:string };
          const rawBody = await readLimitedBody(request, 128 * 1024);
          if (rawBody === null) return json({error:"request_too_large"},413,cors);
          try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({ error:"invalid_json" },400,cors); }
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some(key => !["slug","entry_type","title","summary","body_markdown"].includes(key)) ||
              (body.slug !== undefined && typeof body.slug !== "string") ||
              (body.entry_type !== undefined && typeof body.entry_type !== "string") ||
              (body.title !== undefined && typeof body.title !== "string") ||
              (body.summary !== undefined && body.summary !== null && typeof body.summary !== "string") ||
              (body.body_markdown !== undefined && typeof body.body_markdown !== "string"))
            return json({error:"invalid_lore_fields"},400,cors);
          const slug = String(body.slug || "").trim().toLowerCase();
          const entryType = String(body.entry_type || "").trim().toLowerCase();
          const title = String(body.title || "").trim();
          const summary = body.summary == null ? null : String(body.summary).trim().slice(0,1000);
          const markdown = String(body.body_markdown || "");
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 120 || !entryType || entryType.length > 60 || !title || title.length > 250 || markdown.length > 100000)
            return json({ error:"invalid_lore_fields" },400,cors);
          const entryId = id("lore");
          try {
            await env.DB.prepare("INSERT INTO lore_entries(id,slug,entry_type,title,summary,body_markdown,canon_status,visibility,created_by,updated_by) VALUES(?,?,?,?,?,?,'draft','private',?,?)")
              .bind(entryId,slug,entryType,title,summary,markdown,user.id,user.id).run();
          } catch { return json({ error:"slug_conflict" },409,cors); }
          const created = {id:entryId,title,summary,body_markdown:markdown,canon_status:"draft",visibility:"private"};
          await snapshotLore(env,created,user.id,"Initial draft");
          await auditLore(env,user.id,"lore.create_draft",entryId,{slug,entry_type:entryType});
          return json({ ok:true, item:{id:entryId,slug,entry_type:entryType,title,summary,body_markdown:markdown,canon_status:"draft",visibility:"private"} },201,cors);
        }

        const versionsMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)\/versions$/);
        if (versionsMatch && request.method === "GET") {
          const result = await env.DB.prepare("SELECT id,version_number,title,summary,body_markdown,canon_status,visibility,changed_by,change_note,created_at FROM entry_versions WHERE entry_id=? ORDER BY version_number DESC")
            .bind(versionsMatch[1]).all();
          return json({items:result.results,count:result.results.length},200,cors);
        }

        const publishMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)\/publish$/);
        if (publishMatch && request.method === "POST") {
          const entry = await env.DB.prepare("SELECT id,slug,entry_type,title,summary,body_markdown,canon_status,visibility FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(publishMatch[1]).first<{id:string;slug:string;entry_type:string;title:string;summary:string|null;body_markdown:string;canon_status:string;visibility:string}>();
          if (!entry) return json({error:"not_found"},404,cors);
          if (!entry.title.trim() || !entry.body_markdown.trim() || !entry.slug || !entry.entry_type) return json({error:"publish_validation_failed"},400,cors);
          const versionRow=await env.DB.prepare("SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM entry_versions WHERE entry_id=?").bind(entry.id).first<{next_version:number}>();
          const versionId=id("ver"), auditId=id("aud"), timestamp=nowIso(), versionNumber=versionRow?.next_version??1;
          try {
            // Snapshot, publication state and audit record commit together.
            await env.DB.batch([
              env.DB.prepare("INSERT INTO entry_versions(id,entry_id,version_number,title,summary,body_markdown,canon_status,visibility,changed_by,change_note) VALUES(?,?,?,?,?,?,?,?,?,?)")
                .bind(versionId,entry.id,versionNumber,entry.title,entry.summary,entry.body_markdown,entry.canon_status,entry.visibility,user.id,"Before publish"),
              env.DB.prepare("UPDATE lore_entries SET canon_status='canon',visibility='public',published_at=COALESCE(published_at,?),updated_by=?,updated_at=? WHERE id=?")
                .bind(timestamp,user.id,timestamp,entry.id),
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
                .bind(auditId,user.id,"lore.publish","lore_entry",entry.id,null)
            ]);
          } catch { return json({error:"publish_failed"},500,cors); }
          return json({ok:true,id:entry.id,canon_status:"canon",visibility:"public"},200,cors);
        }

        const unpublishMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)\/unpublish$/);
        if (unpublishMatch && request.method === "POST") {
          const entry = await env.DB.prepare("SELECT id,title,summary,body_markdown,canon_status,visibility FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(unpublishMatch[1]).first<{id:string;title:string;summary:string|null;body_markdown:string;canon_status:string;visibility:string}>();
          if (!entry) return json({error:"not_found"},404,cors);
          const versionRow=await env.DB.prepare("SELECT COALESCE(MAX(version_number),0)+1 AS next_version FROM entry_versions WHERE entry_id=?").bind(entry.id).first<{next_version:number}>();
          const versionId=id("ver"), auditId=id("aud"), timestamp=nowIso(), versionNumber=versionRow?.next_version??1;
          try {
            // Snapshot, visibility change and audit record commit together.
            await env.DB.batch([
              env.DB.prepare("INSERT INTO entry_versions(id,entry_id,version_number,title,summary,body_markdown,canon_status,visibility,changed_by,change_note) VALUES(?,?,?,?,?,?,?,?,?,?)")
                .bind(versionId,entry.id,versionNumber,entry.title,entry.summary,entry.body_markdown,entry.canon_status,entry.visibility,user.id,"Before unpublish"),
              env.DB.prepare("UPDATE lore_entries SET visibility='private',updated_by=?,updated_at=? WHERE id=?")
                .bind(user.id,timestamp,entry.id),
              env.DB.prepare("INSERT INTO audit_log(id,actor_user_id,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?)")
                .bind(auditId,user.id,"lore.unpublish","lore_entry",entry.id,null)
            ]);
          } catch { return json({error:"unpublish_failed"},500,cors); }
          return json({ok:true,id:entry.id,visibility:"private"},200,cors);
        }

        const restoreMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)\/restore\/([a-zA-Z0-9_-]+)$/);
        if (restoreMatch && request.method === "POST") {
          const entry = await env.DB.prepare("SELECT id,title,summary,body_markdown,canon_status,visibility FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(restoreMatch[1]).first<{id:string;title:string;summary:string|null;body_markdown:string;canon_status:string;visibility:string}>();
          const version = await env.DB.prepare("SELECT title,summary,body_markdown,canon_status,visibility FROM entry_versions WHERE id=? AND entry_id=?").bind(restoreMatch[2],restoreMatch[1]).first<{title:string;summary:string|null;body_markdown:string;canon_status:string;visibility:string}>();
          if (!entry || !version) return json({error:"not_found"},404,cors);
          await snapshotLore(env,entry,user.id,"Before restore");
          // Restore content, but keep it private until an explicit publish action.
          await env.DB.prepare("UPDATE lore_entries SET title=?,summary=?,body_markdown=?,canon_status=?,visibility='private',updated_by=?,updated_at=? WHERE id=?")
            .bind(version.title,version.summary,version.body_markdown,version.canon_status,user.id,nowIso(),entry.id).run();
          await auditLore(env,user.id,"lore.restore",entry.id,{version_id:restoreMatch[2]});
          return json({ok:true,id:entry.id,restored_version:restoreMatch[2],visibility:"private"},200,cors);
        }

        const editMatch = url.pathname.match(/^\/api\/author\/lore\/([a-zA-Z0-9_-]+)$/);
        if (editMatch && request.method === "PATCH") {
          let body: {slug?:string;entry_type?:string;title?:string;summary?:string|null;body_markdown?:string;canon_status?:string;visibility?:string};
          const rawBody = await readLimitedBody(request, 128 * 1024);
          if (rawBody === null) return json({error:"request_too_large"},413,cors);
          try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({error:"invalid_json"},400,cors); }
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some(key => !["slug","entry_type","title","summary","body_markdown","canon_status","visibility"].includes(key)) ||
              (body.slug !== undefined && typeof body.slug !== "string") ||
              (body.entry_type !== undefined && typeof body.entry_type !== "string") ||
              (body.title !== undefined && typeof body.title !== "string") ||
              (body.summary !== undefined && body.summary !== null && typeof body.summary !== "string") ||
              (body.body_markdown !== undefined && typeof body.body_markdown !== "string") ||
              (body.canon_status !== undefined && typeof body.canon_status !== "string") ||
              (body.visibility !== undefined && typeof body.visibility !== "string"))
            return json({error:"invalid_lore_fields"},400,cors);
          const entry = await env.DB.prepare("SELECT id,slug,entry_type,title,summary,body_markdown,canon_status,visibility FROM lore_entries WHERE id=? AND deleted_at IS NULL").bind(editMatch[1]).first<any>();
          if (!entry) return json({error:"not_found"},404,cors);
          const allowed = ["slug","entry_type","title","summary","body_markdown","canon_status","visibility"];
          if (!Object.keys(body).length || Object.keys(body).some(key=>!allowed.includes(key))) return json({error:"invalid_lore_fields"},400,cors);
          const next = {...entry};
          if (body.slug !== undefined) next.slug = String(body.slug).trim().toLowerCase();
          if (body.entry_type !== undefined) next.entry_type = String(body.entry_type).trim().toLowerCase();
          if (body.title !== undefined) next.title = String(body.title).trim();
          if (body.summary !== undefined) next.summary = body.summary === null ? null : String(body.summary).trim().slice(0,1000);
          if (body.body_markdown !== undefined) next.body_markdown = String(body.body_markdown);
          if (body.canon_status !== undefined) next.canon_status = String(body.canon_status);
          if (body.visibility !== undefined) next.visibility = String(body.visibility);
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(next.slug) || next.slug.length>120 || !next.entry_type || next.entry_type.length>60 || !next.title || next.title.length>250 || next.body_markdown.length>100000 || !["canon","draft","hypothesis","legend","open_question"].includes(next.canon_status) || !["private","unlisted"].includes(next.visibility))
            return json({error:"invalid_lore_fields"},400,cors);
          await snapshotLore(env,entry,user.id,"Before edit");
          try {
            await env.DB.prepare("UPDATE lore_entries SET slug=?,entry_type=?,title=?,summary=?,body_markdown=?,canon_status=?,visibility=?,updated_by=?,updated_at=? WHERE id=?")
              .bind(next.slug,next.entry_type,next.title,next.summary,next.body_markdown,next.canon_status,next.visibility,user.id,nowIso(),entry.id).run();
          } catch { return json({error:"slug_conflict"},409,cors); }
          await auditLore(env,user.id,"lore.update",entry.id);
          return json({ok:true,item:{id:entry.id,slug:next.slug,entry_type:next.entry_type,title:next.title,summary:next.summary,body_markdown:next.body_markdown,canon_status:next.canon_status,visibility:next.visibility}},200,cors);
        }
        return json({error:"not_found"},404,cors);
      }

      // Reader account endpoints: all records are scoped to the authenticated user.
      if (url.pathname.startsWith("/api/account/")) {
        const user = await currentUser(request, env);
        if (!user) return json({ error: "unauthorized" }, 401, cors);

        if (url.pathname === "/api/account/preferences" && request.method === "GET") {
          const preferences = await env.DB.prepare("SELECT theme,font_size,reading_comfort,updated_at FROM user_preferences WHERE user_id=?").bind(user.id).first();
          return json({ preferences: preferences ?? { theme: "dark", font_size: 100, reading_comfort: "standard" } }, 200, cors);
        }
        if (url.pathname === "/api/account/preferences" && request.method === "PATCH") {
          let body: { theme?: string; font_size?: number; reading_comfort?: string };
          const rawBody = await readLimitedBody(request, 16 * 1024);
          if (rawBody === null) return json({ error: "request_too_large" }, 413, cors);
          try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({ error: "invalid_json" }, 400, cors); }
          const allowed = ["theme", "font_size", "reading_comfort"];
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some(key => !allowed.includes(key)) ||
              (body.theme !== undefined && typeof body.theme !== "string") ||
              (body.font_size !== undefined && typeof body.font_size !== "number") ||
              (body.reading_comfort !== undefined && typeof body.reading_comfort !== "string"))
            return json({ error: "invalid_preference_fields" }, 400, cors);
          if (body.theme !== undefined && !["dark", "light", "system"].includes(body.theme))
            return json({ error: "invalid_theme" }, 400, cors);
          if (body.font_size !== undefined && (!Number.isInteger(body.font_size) || body.font_size < 75 || body.font_size > 200))
            return json({ error: "invalid_font_size" }, 400, cors);
          if (body.reading_comfort !== undefined && !["standard", "comfortable"].includes(body.reading_comfort))
            return json({ error: "invalid_reading_comfort" }, 400, cors);
          if (body.theme === undefined && body.font_size === undefined && body.reading_comfort === undefined)
            return json({ error: "empty_update" }, 400, cors);
          const current = await env.DB.prepare("SELECT theme,font_size,reading_comfort FROM user_preferences WHERE user_id=?").bind(user.id).first<{theme:string;font_size:number;reading_comfort:string}>();
          const next = { theme: body.theme ?? current?.theme ?? "dark", font_size: body.font_size ?? current?.font_size ?? 100, reading_comfort: body.reading_comfort ?? current?.reading_comfort ?? "standard" };
          await env.DB.prepare("INSERT INTO user_preferences(user_id,theme,font_size,reading_comfort,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET theme=excluded.theme,font_size=excluded.font_size,reading_comfort=excluded.reading_comfort,updated_at=excluded.updated_at")
            .bind(user.id, next.theme, next.font_size, next.reading_comfort, nowIso()).run();
          return json({ ok: true, preferences: next }, 200, cors);
        }

        const progressList = url.pathname === "/api/account/reading-progress" && request.method === "GET";
        if (progressList) {
          const result = await env.DB.prepare(
            "SELECT rp.entry_id,rp.progress,rp.last_position,rp.completed,rp.updated_at,l.slug,l.title FROM reading_progress rp JOIN lore_entries l ON l.id=rp.entry_id WHERE rp.user_id=? AND l.visibility='public' AND l.canon_status='canon' AND l.deleted_at IS NULL ORDER BY rp.updated_at DESC"
          ).bind(user.id).all();
          return json({ items: result.results, count: result.results.length }, 200, cors);
        }

        const progressMatch = url.pathname.match(/^\/api\/account\/reading-progress\/([a-zA-Z0-9_-]+)$/);
        if (progressMatch && request.method === "PUT") {
          const entryId = progressMatch[1];
          const entry = await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND visibility='public' AND canon_status='canon' AND deleted_at IS NULL").bind(entryId).first();
          if (!entry) return json({ error: "not_found" }, 404, cors);
          let body: { progress?: number; last_position?: string | null; completed?: boolean };
          const rawBody = await readLimitedBody(request, 16 * 1024);
          if (rawBody === null) return json({ error: "request_too_large" }, 413, cors);
          try { body = JSON.parse(new TextDecoder().decode(rawBody)) as typeof body; } catch { return json({ error: "invalid_json" }, 400, cors); }
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some(key => !["progress", "last_position", "completed"].includes(key)))
            return json({ error: "invalid_progress_fields" }, 400, cors);
          if (typeof body.progress !== "number" || !Number.isFinite(body.progress) || body.progress < 0 || body.progress > 1)
            return json({ error: "invalid_progress", message: "progress must be a number from 0 to 1." }, 400, cors);
          if (body.last_position !== undefined && body.last_position !== null && (typeof body.last_position !== "string" || body.last_position.length > 500))
            return json({ error: "invalid_position" }, 400, cors);
          if (body.completed !== undefined && typeof body.completed !== "boolean")
            return json({ error: "invalid_completed" }, 400, cors);
          const completed = body.completed === true || body.progress >= 1 ? 1 : 0;
          await env.DB.prepare("INSERT INTO reading_progress(user_id,entry_id,progress,last_position,completed,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,entry_id) DO UPDATE SET progress=excluded.progress,last_position=excluded.last_position,completed=excluded.completed,updated_at=excluded.updated_at")
            .bind(user.id, entryId, body.progress, body.last_position ?? null, completed, nowIso()).run();
          return json({ ok: true, entry_id: entryId, progress: body.progress, last_position: body.last_position ?? null, completed: completed === 1, updated_at: nowIso() }, 200, cors);
        }

        if (url.pathname === "/api/account/history" && request.method === "GET") {
          const result = await env.DB.prepare(
            "SELECT h.entry_id,h.last_opened_at,h.open_count,l.slug,l.entry_type,l.title,l.summary FROM reading_history h JOIN lore_entries l ON l.id=h.entry_id WHERE h.user_id=? AND l.visibility='public' AND l.canon_status='canon' AND l.deleted_at IS NULL ORDER BY h.last_opened_at DESC LIMIT 30"
          ).bind(user.id).all();
          return json({ items: result.results, count: result.results.length }, 200, cors);
        }
        const historyMatch = url.pathname.match(/^\/api\/account\/history\/([a-zA-Z0-9_-]+)$/);
        if (historyMatch && request.method === "POST") {
          const entryId = historyMatch[1];
          const entry = await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND visibility='public' AND canon_status='canon' AND deleted_at IS NULL").bind(entryId).first();
          if (!entry) return json({ error: "not_found" }, 404, cors);
          await env.DB.prepare("INSERT INTO reading_history(user_id,entry_id,last_opened_at,open_count) VALUES(?,?,?,1) ON CONFLICT(user_id,entry_id) DO UPDATE SET last_opened_at=excluded.last_opened_at,open_count=reading_history.open_count+1")
            .bind(user.id, entryId, nowIso()).run();
          await env.DB.prepare("DELETE FROM reading_history WHERE user_id=? AND entry_id NOT IN (SELECT entry_id FROM reading_history WHERE user_id=? ORDER BY last_opened_at DESC LIMIT 30)")
            .bind(user.id, user.id).run();
          return json({ ok: true, entry_id: entryId }, 200, cors);
        }

        if (url.pathname === "/api/account/favorites" && request.method === "GET") {
          const result = await env.DB.prepare(
            "SELECT f.entry_id,f.created_at,l.slug,l.entry_type,l.title,l.summary FROM favorites f JOIN lore_entries l ON l.id=f.entry_id WHERE f.user_id=? AND l.visibility='public' AND l.canon_status='canon' AND l.deleted_at IS NULL ORDER BY f.created_at DESC"
          ).bind(user.id).all();
          return json({ items: result.results, count: result.results.length }, 200, cors);
        }
        const favoriteMatch = url.pathname.match(/^\/api\/account\/favorites\/([a-zA-Z0-9_-]+)$/);
        if (favoriteMatch && (request.method === "PUT" || request.method === "DELETE")) {
          const entryId = favoriteMatch[1];
          const entry = await env.DB.prepare("SELECT id FROM lore_entries WHERE id=? AND visibility='public' AND canon_status='canon' AND deleted_at IS NULL").bind(entryId).first();
          if (!entry) return json({ error: "not_found" }, 404, cors);
          if (request.method === "PUT") {
            await env.DB.prepare("INSERT OR IGNORE INTO favorites(user_id,entry_id) VALUES(?,?)").bind(user.id, entryId).run();
            return json({ ok: true, entry_id: entryId, favorited: true }, 200, cors);
          }
          await env.DB.prepare("DELETE FROM favorites WHERE user_id=? AND entry_id=?").bind(user.id, entryId).run();
          return json({ ok: true, entry_id: entryId, favorited: false }, 200, cors);
        }
        return json({ error: "not_found" }, 404, cors);
      }

      const mediaReadMatch=url.pathname.match(/^\/api\/media\/([a-zA-Z0-9_-]+)$/);
      if (mediaReadMatch && request.method === "GET") {
        if (!env.MEDIA) return json({error:"media_storage_unavailable"},503,cors);
        const asset=await env.DB.prepare("SELECT m.id,m.storage_key,m.mime_type,m.filename,m.entry_id,l.visibility,l.canon_status,l.deleted_at FROM media_assets m LEFT JOIN lore_entries l ON l.id=m.entry_id WHERE m.id=? LIMIT 1")
          .bind(mediaReadMatch[1]).first<{id:string;storage_key:string;mime_type:string;filename:string;entry_id:string|null;visibility:string|null;canon_status:string|null;deleted_at:string|null}>();
        if (!asset) return json({error:"not_found"},404,cors);
        const isPublic=Boolean(asset.entry_id&&asset.visibility==="public"&&asset.canon_status==="canon"&&!asset.deleted_at);
        if (!isPublic) {
          const user=await currentUser(request,env);
          if (!user || !(await hasEditorialAccess(env,user.id))) return json({error:"not_found"},404,cors);
        }
        const object=await env.MEDIA.get(asset.storage_key);
        if (!object) return json({error:"media_object_missing"},404,cors);
        const headers=new Headers({...cors,"content-type":asset.mime_type,"x-content-type-options":"nosniff","content-disposition":"inline; filename=diada-media."+({ "image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[asset.mime_type]||"bin"),"cache-control":isPublic?"public, max-age=300":"private, no-store"});
        return new Response(object.body,{status:200,headers});
      }

      // Readers can only retrieve entries explicitly published as public canon.
      if (url.pathname === "/api/lore" && request.method === "GET") {
        const type = url.searchParams.get("type");
        const q = url.searchParams.get("q");
        const requestedLimit = url.searchParams.get("limit");
        const parsedLimit = requestedLimit === null ? 30 : Number(requestedLimit);
        if (type !== null && (!/^[a-z0-9_-]{1,60}$/i.test(type)))
          return json({ error: "invalid_type" }, 400, cors);
        if (q !== null && q.length > 100)
          return json({ error: "invalid_query" }, 400, cors);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1)
          return json({ error: "invalid_limit" }, 400, cors);
        const limit = Math.min(parsedLimit, 100);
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

      if (url.pathname.startsWith("/api/admin"))
        return json({ error: "not_implemented", message: "Author/admin routes are not enabled until role-protected content operations are added." },501,cors);

      return json({ error: "not_found" },404,cors);
    } catch (error) {
      // Avoid exposing database details, hashes, or internal stack traces to clients.
      return json({error:"internal_error"},500,cors);
    }
  },
};
