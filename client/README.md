# Diada web API adapters

The static atlas includes browser-side adapters in `client/api.js` and `client/account-api.js`.

## Public lore adapter
- Calls public `GET /api/lore`, `GET /api/lore/{id-or-slug}`, and `GET /api/health`.
- Adds a 10-second request timeout, JSON response validation, and no-cache requests.
- When the API is configured, the encyclopedia page replaces demo cards with published entries from the backend.
- If the API URL is not configured or the request fails, existing static demo content remains visible and the status line explains the fallback.
- Sends no credentials; intended for public lore reads.

## Reader account adapter
- Exposes register/login/me/logout and authenticated reader endpoints for reading progress, history, favorites, and preferences.
- Uses Bearer auth per request, URL-encodes entry IDs, handles JSON errors with HTTP status and API error code, and uses a 10-second timeout.
- The adapter does **not** store or persist access tokens. The caller must keep a token only in session memory until browser-session design is reviewed.
- No reader account UI is wired yet; this is a reusable client layer for the next implementation stage.

## Configure the API URL
Before connecting a deployed Worker, set one of these on the site:
- `window.DIADA_API_BASE = "https://your-worker.example"` before loading the adapter, or
- a `meta[name="diada-api-base"]` tag with the Worker origin as its content.

Do not put secrets or admin tokens in this configuration.

## Current limitation
The Worker/API is still not deployed, so the current website continues to use static demo content. The adapters are committed in the feature branch and ready for a configured test API. The atlas map, people, characters, history, and bestiary remain static. Before public login launch, decide on secure browser session handling; do not put production bearer tokens in localStorage.
