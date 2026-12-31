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
- Browser registration/login support an opt-in cookie mode via `X-Diada-Session: cookie`: session token is stored in a Secure, HttpOnly, SameSite=None cookie scoped to `/api`; JS never receives the raw token. Browser requests use credentialed CORS and the custom header. Cookie-authenticated state-changing requests require the exact configured `APP_ORIGIN` and cookie-mode header as a CSRF guard. Bearer sessions remain supported for Android/native clients, which must use platform secure storage.
- Cookie mode requires `APP_ORIGIN` to match the exact website origin and HTTPS for the Secure cookie. Configure CORS and the site API base together before deployment; do not enable broad wildcard origins.
- API is not deployed or production-ready. Email verification/recovery, full security review, browser end-to-end testing, and production hardening remain outstanding. Core reader and author routes have automated behavior tests.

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

### `GET /api/account/preferences`
Returns the authenticated user's reading preferences. Defaults are `theme: dark`, `font_size: 100`, and `reading_comfort: standard`.

### `PATCH /api/account/preferences`
Partial update. Request example:
```json
{ "theme": "system", "font_size": 115, "reading_comfort": "comfortable" }
```
Accepted values: theme `dark|light|system`; font size integer `75..200`; reading comfort `standard|comfortable`. Empty updates and invalid values return `400`. Response contains `{ "ok": true, "preferences": { ... } }`.

All reader routes are implemented in code but not deployed. Every account route requires a valid session and scopes all SQL by the authenticated user ID. Never accept a user ID from the request body as the ownership authority.

## Author content routes (implemented in code; not deployed)

All routes require an active session and server-assigned `author` or `master` role. Reader accounts receive 403.

### `GET /api/author/lore?q={search}&status={canon_status}&visibility={visibility}&limit={1..100}`

Returns author-visible entries including private drafts; filters are optional and safe-listed. Default limit is 50, maximum 100.

### `GET /api/author/lore/{id}`

Returns one full entry including private body content and editorial metadata. Access is role-gated.

All routes require a valid bearer session and a server-assigned `author` or `master` role. Reader accounts receive `403 forbidden`; signup cannot assign editorial roles. Every mutation records an audit event and snapshots the previous content into `entry_versions`.

### `POST /api/author/lore`

Creates a private draft. Required: `slug` (lowercase letters/numbers/hyphens), `entry_type`, `title`; optional `summary`, `body_markdown`. Limits: slug 120, type 60, title 250, summary 1000, markdown 100000 characters. Initial status is always `draft/private`, regardless of client claims. Returns `201`; duplicate slug returns `409 slug_conflict`.

### `PATCH /api/author/lore/{id}`

Edits allowed content fields: slug, entry_type, title, summary, body_markdown, canon_status, visibility. Visibility can only be `private` or `unlisted` here; public status requires the explicit publish route. Every edit saves the prior state as a version. Invalid fields return `400`; duplicate slug returns `409`.

### Author lore relations

All relation endpoints require an active author/master session.

- `GET /api/author/lore/{id}/relations` lists both outgoing and incoming links from/to a lore entry. Each item includes `direction` (`outgoing` or `incoming`), relation metadata, and the linked entry's metadata (`linked_entry_id`, `linked_title`, `linked_slug`, `linked_type`, `linked_status`, `linked_visibility`), including private editorial records.
- `POST /api/author/lore/{id}/relations` creates an outgoing link. JSON body: `{ "to_entry_id": "lore_…", "relation_type": "located_in", "description": "Optional explanation" }`. Both entries must exist and not be soft-deleted. Self-links and invalid relation types are rejected; duplicate (source,target,type) returns `409 relation_conflict`. Description is limited to 1000 characters.
- `DELETE /api/author/relations/{relation-id}` removes an existing relation.
- Create/delete operations are written to the editorial audit log. Relation list/create/delete are implemented and covered by API tests, including incoming and outgoing relation listing, on the feature branch only; not deployed.

### `POST /api/author/lore/{id}/publish`

Validates that title, slug, type, and body are present, snapshots the prior state, then sets `canon_status=canon` and `visibility=public`. Published material becomes visible through public lore endpoints.

### `POST /api/author/lore/{id}/unpublish`

Snapshots the current state and changes visibility to `private`. The record remains stored and is no longer returned by public routes.

### `GET /api/author/lore/{id}/versions`

Returns version snapshots in descending version order, including content and change note.

### `POST /api/author/lore/{id}/restore/{version-id}`

Restores content/status from a version, snapshots the current state first, and forces visibility to private. Republishing requires a separate publish call.

The current test suite checks reader denial, draft invisibility, edit/version creation, publish/unpublish visibility, invalid content, slug conflict, and audit records. These routes are code and CI-tested only; they are not deployed.

## Author media API (feature branch, R2 binding required)

All author media routes require a valid session and server-assigned author/master role. Upload is not enabled until the Worker has a private R2 bucket bound as `MEDIA`.

### `POST /api/author/media?entry_id={optional-lore-id}&media_type=image|map|diagram`

Upload raw image bytes (not JSON or multipart). Allowed `Content-Type`: `image/png`, `image/jpeg`, `image/webp`. Max size 5 MiB. The Worker validates MIME allowlist and basic file signature, creates a random opaque media ID/storage key, writes the object to R2 and metadata to D1, and records an audit event. Optional `X-Media-Filename` is sanitized and stored as metadata only. SVG, empty files, oversized files, unsupported MIME, and signature mismatches are rejected. Returns `201` with metadata only; never returns the storage key or R2 URL. Missing R2 binding returns `503 media_storage_unavailable`.

### `GET /api/author/media?entry_id={optional-lore-id}`

Author/master-only metadata listing; no storage key or object URL in results.

### `GET /api/media/{media-id}`

Serves the object only if attached to an entry that is public + canon + not soft-deleted, or if the requester has author/master access. Unattached and draft media are not public. Response uses stored raster MIME, `X-Content-Type-Options: nosniff`, generated inline filename, and private/no-store caching for non-public assets. Missing metadata/object returns 404.

### `DELETE /api/author/media/{media-id}`

Author/master-only. Removes the R2 object and D1 metadata, then records an audit event. Production deletion/cleanup policies remain subject to review.

These routes are implemented and covered by Miniflare D1/R2 behavior tests on the feature branch only. They are not deployed. Staging R2 bucket creation and upload/serve/delete smoke testing are still pending.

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
- Automated tests cover public/private canon filtering, reader-only registration, auth failures, expiry/revocation, ownership isolation, author role enforcement, draft lifecycle, publishing, version snapshots, and audit logging.
- D1 migrations are reproducible; Worker secrets/configuration are set outside source code.
- Deployment and production smoke tests are explicitly approved by the project owner.


## Browser cookie session mode (feature branch)

- Auth requests include `X-Diada-Session: cookie`; the Worker sets `diada_session` as Secure, HttpOnly, SameSite=None, Path=/api, 30-day cookie and omits the raw access token from JSON.
- Browser adapter sends `credentials: include`; CORS must echo the exact configured `APP_ORIGIN`, allow credentials, and allow `x-diada-session`.
- Cookie-backed non-read requests are rejected unless Origin equals `APP_ORIGIN` and the cookie-mode header is present. This is an Origin-based CSRF check, not a substitute for complete security review.
- Logout revokes the DB session and clears the cookie. Bearer mode remains available for non-browser clients.
- This is implemented and test-covered on the feature branch only; it is not deployed or production-approved.


## Author browser adapter

`client/author-api.js` wraps author list/read/create/update/publish/unpublish/version/restore and relation list/create/delete routes. It supports browser cookie mode or Bearer sessions, sends credentialed requests, URL-encodes IDs, and preserves API error status/code. It does not assign roles or bypass server checks. Adapter behavior is tested in `client/tests/author-api.test.cjs`; a complete author UI has not yet been added.
