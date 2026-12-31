/* Diada public API adapter — static-site friendly, no build step. */
(function (global) {
  "use strict";

  function normalizeBase(baseUrl) {
    if (!baseUrl || typeof baseUrl !== "string") {
      throw new Error("API base URL is not configured");
    }
    return baseUrl.trim().replace(/\/+$/, "");
  }

  async function request(baseUrl, path, options) {
    const url = normalizeBase(baseUrl) + path;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
        ...(options || {})
      });
      if (!response.ok) {
        throw new Error("API request failed (" + response.status + ")");
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getPublicLore(baseUrl, filters) {
    const params = new URLSearchParams();
    if (filters && filters.type) params.set("type", filters.type);
    if (filters && filters.q) params.set("q", filters.q);
    params.set("limit", String((filters && filters.limit) || 100));
    const payload = await request(baseUrl, "/api/lore?" + params.toString());
    if (!payload || !Array.isArray(payload.items)) {
      throw new Error("Unexpected public lore API response");
    }
    return payload.items.filter(item =>
      item && item.canon_status === "canon" && item.visibility !== "private"
    );
  }

  async function getPublicLoreEntry(baseUrl, idOrSlug) {
    if (!idOrSlug || typeof idOrSlug !== "string") {
      throw new Error("Entry id or slug is required");
    }
    return request(baseUrl, "/api/lore/" + encodeURIComponent(idOrSlug));
  }

  async function health(baseUrl) {
    return request(baseUrl, "/api/health");
  }

  global.DiadaApi = Object.freeze({
    getPublicLore,
    getPublicLoreEntry,
    health
  });
})(window);
