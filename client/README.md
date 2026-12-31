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
- Uses credentialed CORS and a Secure, HttpOnly, SameSite=None session cookie for browser login. The cookie is never readable by JavaScript; account requests use a custom `X-Diada-Session: cookie` header and `credentials: include`.
- Cookie-authenticated state-changing requests require the configured exact `APP_ORIGIN` plus the session-mode header, providing an Origin-based CSRF guard. The API continues to support Bearer sessions for native clients and automated tools.
- URL-encodes entry IDs, handles JSON errors with HTTP status and API error code, and uses a 10-second timeout.
- The account page attempts `GET /api/auth/me` on load to restore the browser session. Registration/login set the HttpOnly cookie; logout revokes the database session and clears the cookie.

## Configure the API URL
Before connecting a deployed Worker, set one of these on the site:
- `window.DIADA_API_BASE = "https://your-worker.example"` before loading the adapter, or
- a `meta[name="diada-api-base"]` tag with the Worker origin as its content.

Do not put secrets or admin tokens in this configuration.

## Current limitation
The Worker/API is still not deployed, so the current website continues to use static demo content. The adapters are committed in the feature branch and ready for a configured test API. The atlas map, people, characters, history, and bestiary remain static. Before public login launch, implement a secure persistent session strategy (prefer an HttpOnly Secure SameSite cookie or an equivalent reviewed design); do not put production bearer tokens in localStorage.


## Author API adapter

`author-api.js` exposes role-gated operations for listing/searching editorial entries (including private drafts), reading one entry, creating/updating drafts, publishing/unpublishing, viewing version history, and restoring a version. It supports browser cookie session mode or Bearer session mode; the Worker remains the source of truth for role checks. Adapter tests are in `tests/author-api.test.cjs`.

The author adapter is a service layer only. A complete author-facing UI and role bootstrap flow are still future work; no public author signup or client-side role assignment is supported.


### Author workshop UI

When the authenticated `/api/auth/me` profile returns the server-assigned `author` or `master` role, the account dashboard reveals the author workshop. Reader signup cannot reveal it or grant permissions. The workshop lists entries, opens and edits them, creates private drafts, saves, publishes/unpublishes, reads version history and restores a selected version. The Worker rechecks elevated access on every operation.

The draft preview is intentionally text-only: Markdown source is displayed with `textContent` in a `pre` element. It is not a rich Markdown renderer and does not inject author content as HTML. UI structure and role-gating checks live in `tests/author-workshop-ui.test.cjs`.
