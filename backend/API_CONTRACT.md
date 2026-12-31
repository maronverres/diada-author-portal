# Diada API contract (v1 draft)

**Status:** contract draft for client integration; not a claim that every route is implemented or deployed.
**Backend branch:** `feature/backend-foundation`
**Base path:** `/api`
**Clients:** current website and future Android app share this API and D1 database.

## Principles

- Public reading requires no account. Only entries explicitly marked `visibility='public'`, `canon_status='canon'`, and not soft-deleted are exposed.
- Both clients use the same account identity and API. Clients must never connect to D1 directly.
- Self-registration creates only the `reader` role. `author` and `master` are granted out-of-band and checked on the server for every privileged action.
- Personal notes are private to their owner; never include them in author/admin listing responses.
- Treat every response as untrusted input; validate it in the client. Never put passwords, API keys, or master secrets in URLs or client code.
- Current auth prototype returns a bearer token. Before public web launch, decide and test safe browser storage (prefer HttpOnly/Secure cookie or a suitable same-origin BFF pattern; do not use localStorage for production session tokens). Android should use platform secure storage.
- API is not deployed or production-ready. Email verification/recovery, thorough security review, automated behavior tests, and author routes remain outstanding.

## Common response conventions

JSON request and response bodies use UTF-8. Successful list responses use `items` and `count`. Error response shape:

```json
{ "error": "stable_machine_code", "message": "Optional safe explanation" }
```

Expected statuses: `200` success, `201` resource created (future CRUD), `204` preflight/no content, `400` invalid input, `401` missing/invalid session, `403` insufficient role, `404` missing or not-public resource, `409` conflict, `429` rate limit, `500` unexpected server failure, `501` route deliberately not implemented.

Do not expose database errors, password hashes, session hashes, internal stack traces, or private content in error messages.

## Current implemented routes (code exists; not deployed)

### `GET /api/health`

No authentication.

Example:
```json
{ "ok": true, "service": "diada-api", "stage": "auth-foundation" }
```

### `GET /api/lore?type={entry_type}&q={search}&limit={1..100}`

No authentication. All query parameters are optional. Default limit is 30, maximum 100. Returns published canon entries only.

Example:
```json
{
  "items": [
    {
      "id": "lore_…",
      "slug": "example",
      "entry_type": "region",
      "title": "Example region",
      "summary": "Short public description",
      "body_markdown": "Public article text",
      "canon_status": "canon",
      "published_at": "2026-12-31T00:00:00.000Z",
      "updated_at": "2026-12-31T00:00:00.000Z"
    }
  ],
  "count": 1
}
```

### `GET /api/lore/{id-or-slug}`

No authentication. Returns one published canon entry or `404 not_found`.

### `POST /api/auth/register`

No authentication. Creates reader account only; email and password required, display name optional. Password length currently 12–128 characters.

Request:
```json
{ "email": "reader@example.com", "password": "minimum12chars", "display_name": "Reader" }
```

Successful response includes `user`, `access_token`, `token_type: "Bearer"`, and `expires_in` (30 days). Current errors include `invalid_email`, `weak_password`, `account_exists`, and `too_many_attempts`.

### `POST /api/auth/login`

No authentication. Request:
```json
{ "email": "reader@example.com", "password": "password" }
```

Success returns the same session shape as registration. Invalid credentials return `401 invalid_credentials`.

### `GET /api/auth/me`

Requires `Authorization: Bearer <access_token>`. Returns the current user's id, email, display name, and server-assigned roles. Invalid/expired/revoked session returns `401 unauthorized`.

### `POST /api/auth/logout`

Accepts `Authorization: Bearer <access_token>`; revokes that session and returns `{ "ok": true }`. A missing token currently also returns success.

## Reader account routes (implemented in code; not deployed)

All routes below require `Authorization: Bearer <access_token>`. Every query is scoped to the authenticated user ID, and entry IDs must refer to public, published canon records.

### `GET /api/account/reading-progress`
Returns progress rows for the current reader, newest updated first. Each item includes `entry_id`, `progress` (fraction from 0 to 1), `last_position`, `completed`, `updated_at`, `slug`, and `title`.

### `PUT /api/account/reading-progress/{entry-id}`
Upserts the current user's progress. Request:
```json
{ "progress": 0.42, "last_position": "section-3/paragraph-4", "completed": false }
```
`progress` is required and must be finite from 0 to 1. `last_position` is optional, nullable, and at most 500 characters. `completed` is optional boolean; a progress value of 1 automatically marks the entry completed. Returns the saved values.

### `GET /api/account/history`
Returns the current user's last 30 distinct opened entries, newest first. Items include entry metadata, `last_opened_at`, and `open_count`.

### `POST /api/account/history/{entry-id}`
Records an opening, increments `open_count`, moves the entry to the top of history, and trims older entries so only the latest 30 distinct records remain. Returns `{ "ok": true, "entry_id": "…" }`.

### `GET /api/account/favorites`
Returns the current user's favorites with public entry metadata, newest added first. No API-side count cap.

### `PUT /api/account/favorites/{entry-id}`
Adds a favorite idempotently; repeated requests do not create duplicates.

### `DELETE /api/account/favorites/{entry-id}`
Removes a favorite idempotently.

Invalid/missing session returns `401`; invalid progress/position returns `400`; missing or non-public entries return `404`. Account data is never accepted with a caller-supplied user ID.

## Planned reader MVP routes (not implemented)



These are proposed route shapes based on approved product requirements; implement only after checking the existing schema and adding tests.

- `GET /api/account/reading-progress` — list progress owned by current user.
- `PUT /api/account/reading-progress/{entry-id}` — upsert percentage and last position; validate entry visibility and bounds.
- `GET /api/account/history` — recent opened entries, capped at 30.
- `POST /api/account/history/{entry-id}` — record opening; move entry to newest position and enforce 30-item cap.
- `GET /api/account/favorites` — list current user's favorites.
- `PUT /api/account/favorites/{entry-id}` — add favorite idempotently.
- `DELETE /api/account/favorites/{entry-id}` — remove favorite.
- `GET /api/account/preferences` and `PATCH /api/account/preferences` — get/update validated reading preferences.

Every planned account route requires a valid session and scopes all SQL by the authenticated user ID. Never accept a user ID from the request body as the ownership authority.

## Planned author routes (not implemented)

- `POST /api/author/lore` — create draft.
- `PATCH /api/author/lore/{id}` — edit entry.
- `POST /api/author/lore/{id}/publish` — publish only after server-side validation.
- `POST /api/author/lore/{id}/unpublish` — remove from public listing.
- `GET /api/author/lore/{id}/versions` — revision history.
- `POST /api/author/lore/{id}/restore/{version-id}` — restore prior version.

All require server-side `author` or `master` role checks and audit logging. Public API must never expose drafts, private sources, or internal moderation fields.

## Client integration order

1. Keep public browsing on existing static UI until API data parity is checked.
2. Add a client-side API adapter with base URL configurable per environment; centralize error handling and request timeout.
3. Connect public lore list/detail and compare result fields against current site content.
4. Add login/register UI only after auth security review and a safe token/session storage decision.
5. Add reader progress/history/favorites after their endpoints and ownership tests exist.
6. Build Android against the same documented routes; start with online read + local cache, then add offline synchronization separately.

## Release gate before public deployment

- Email verification and password reset flow are implemented.
- Browser session handling is safe; no production bearer token in localStorage.
- CORS allows only explicitly configured client origins; production configuration verified.
- Automated tests cover public/private canon filtering, reader-only registration, auth failures, expiry/revocation, ownership isolation, and author/master role enforcement.
- D1 migrations are reproducible; Worker secrets/configuration are set outside source code.
- Deployment and production smoke tests are explicitly approved by the project owner.
