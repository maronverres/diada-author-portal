/* Diada web reader adapter. Browser sessions use Secure HttpOnly cookies; native clients should use a separate secure token adapter. */
(function (global) {
  "use strict";

  function baseUrl(base) {
    if (!base || typeof base !== "string") throw new Error("API base URL is not configured");
    return base.trim().replace(/\/+$/, "");
  }

  async function send(base, path, method, token, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token === "cookie") headers["X-Diada-Session"] = "cookie";
    else if (token) headers.Authorization = "Bearer " + token;
    try {
      const response = await fetch(baseUrl(base) + path, {
        method,
        headers,
        credentials: "include",
        cache: "no-store",
        signal: controller.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      if (response.status === 204) return null;
      let payload;
      try { payload = await response.json(); }
      catch (_) { throw new Error("API returned invalid JSON"); }
      if (!response.ok) {
        const error = new Error(payload && payload.message ? payload.message : "API request failed (" + response.status + ")");
        error.status = response.status;
        error.code = payload && payload.error ? payload.error : "request_failed";
        throw error;
      }
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  }

  const auth = {
    register: (base, data) => send(base, "/api/auth/register", "POST", "cookie", data),
    login: (base, data) => send(base, "/api/auth/login", "POST", "cookie", data),
    me: (base, token) => send(base, "/api/auth/me", "GET", token),
    logout: (base, token) => send(base, "/api/auth/logout", "POST", token, {})
  };

  const account = {
    getProgress: (base, token) => send(base, "/api/account/reading-progress", "GET", token),
    saveProgress: (base, token, entryId, data) => send(base, "/api/account/reading-progress/" + encodeURIComponent(entryId), "PUT", token, data),
    getHistory: (base, token) => send(base, "/api/account/history", "GET", token),
    recordOpen: (base, token, entryId) => send(base, "/api/account/history/" + encodeURIComponent(entryId), "POST", token, {}),
    getFavorites: (base, token) => send(base, "/api/account/favorites", "GET", token),
    addFavorite: (base, token, entryId) => send(base, "/api/account/favorites/" + encodeURIComponent(entryId), "PUT", token, {}),
    removeFavorite: (base, token, entryId) => send(base, "/api/account/favorites/" + encodeURIComponent(entryId), "DELETE", token),
    getPreferences: (base, token) => send(base, "/api/account/preferences", "GET", token),
    updatePreferences: (base, token, data) => send(base, "/api/account/preferences", "PATCH", token, data)
  };

  global.DiadaAccountApi = Object.freeze({ auth: Object.freeze(auth), account: Object.freeze(account) });
})(window);
