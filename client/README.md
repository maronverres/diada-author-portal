# Diada web API adapter

The static atlas now includes a small browser-side adapter at `client/api.js`.

## What it does
- Calls the public `GET /api/lore`, `GET /api/lore/{id-or-slug}`, and `GET /api/health` endpoints.
- Adds a 10-second request timeout, JSON response validation, and no-cache requests.
- When the API is configured, the encyclopedia page replaces its demo cards with published entries returned by the backend.
- If the API URL is not configured or the request fails, the existing static demo content remains visible and the status line explains that fallback is active.
- No credentials are sent by this adapter; it is only for public lore reads.

## Configure the API URL
Before connecting a deployed Worker, set one of these on the site:
- `window.DIADA_API_BASE = "https://your-worker.example"` before loading `client/api.js`, or
- a `meta[name="diada-api-base"]` tag with the Worker origin as its content.

Do not put secrets or admin tokens in this configuration. Public lore endpoints only.

## Current limitation
The Worker/API is still not deployed, so the current website continues to use its static demo content. The adapter is committed in the feature branch and ready for a configured test API. The atlas map, people, characters, history, and bestiary remain static in this first integration pass.
