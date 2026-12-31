/* Diada author API adapter. The Worker enforces author/master roles on every route. */
(function (global) {
  "use strict";
  function baseUrl(base) {
    if (!base || typeof base !== "string") throw new Error("API base URL is not configured");
    return base.trim().replace(/\/+$/, "");
  }
  async function send(base, path, method, session, body) {
    const headers = { "content-type": "application/json" };
    if (session === "cookie") headers["X-Diada-Session"] = "cookie";
    else if (session) headers.Authorization = "Bearer " + session;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(baseUrl(base) + path, {
        method, headers, credentials: "include", cache: "no-store", signal: controller.signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { throw new Error("API returned invalid JSON"); }
      if (!response.ok) {
        const error = new Error(data?.message || data?.error || "API request failed");
        error.status = response.status;
        error.code = data?.error;
        throw error;
      }
      return data;
    } finally { clearTimeout(timeout); }
  }
  const idPath = id => encodeURIComponent(String(id));
  global.DiadaAuthorApi = Object.freeze({
    list: (base, session, filters = {}) => {
      const query = new URLSearchParams();
      for (const [key,value] of Object.entries(filters)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
      return send(base, "/api/author/lore" + (query.size ? "?" + query.toString() : ""), "GET", session);
    },
    get: (base, session, id) => send(base, "/api/author/lore/" + idPath(id), "GET", session),
    create: (base, session, data) => send(base, "/api/author/lore", "POST", session, data),
    update: (base, session, id, data) => send(base, "/api/author/lore/" + idPath(id), "PATCH", session, data),
    publish: (base, session, id) => send(base, "/api/author/lore/" + idPath(id) + "/publish", "POST", session, {}),
    unpublish: (base, session, id) => send(base, "/api/author/lore/" + idPath(id) + "/unpublish", "POST", session, {}),
    versions: (base, session, id) => send(base, "/api/author/lore/" + idPath(id) + "/versions", "GET", session),
    restore: (base, session, id, versionId) => send(base, "/api/author/lore/" + idPath(id) + "/restore/" + idPath(versionId), "POST", session, {}),
    relations: (base, session, id) => send(base, "/api/author/lore/" + idPath(id) + "/relations", "GET", session),
    addRelation: (base, session, id, data) => send(base, "/api/author/lore/" + idPath(id) + "/relations", "POST", session, data),
    deleteRelation: (base, session, relationId) => send(base, "/api/author/relations/" + idPath(relationId), "DELETE", session),
  });
})(typeof window !== "undefined" ? window : globalThis);
