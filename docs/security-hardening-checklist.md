# Diada backend security hardening checklist

This checklist tracks work required before exposing the author API beyond a controlled staging environment. Passing CI validates automated behavior; it does not replace a security review or a live staging smoke test.

## Implemented and covered by tests

- [x] Exact-origin credentialed CORS and cookie-session origin guard.
- [x] Reader-only registration; author/master roles checked server-side.
- [x] Password hashing with PBKDF2-SHA-256 and random salt.
- [x] Session expiry and logout revocation.
- [x] Authentication attempt throttling across login, registration, and other auth routes, with regression coverage for the threshold and cross-route lockout.
- [x] Bounded request bodies for login/register (16 KiB), reader account requests, author lore create/edit (128 KiB), author relation create (16 KiB), and media upload (5 MiB).
- [x] Strict field/type checks for auth, reader account preferences/progress, author lore, and author relation payloads.
- [x] Public lore pagination and filter validation with caps.
- [x] Media MIME allowlist, basic file signatures, private-by-default storage, access control, and short public cache lifetime.
- [x] Audit records for author lore/media operations and compensating cleanup on media upload audit failure.
- [x] Automated regression coverage for role denial, private canon, media rollback, delete failure preservation, and unpublish access revocation.

## Before staging is considered validated

- [ ] Provision isolated staging Worker, D1 database, R2 bucket, and site origin; never reuse production resources.
- [ ] Apply migrations to staging and run the staging smoke workflow against the actual deployed API.
- [ ] Verify cookie flow, CORS, registration/login/logout, reader account data, author CRUD, publish/unpublish, media upload/read/delete, and restore against real Cloudflare bindings.
- [ ] Check logs for unexpected secrets, tokens, password hashes, request bodies, or private content.
- [ ] Confirm backup/restore and migration rollback procedures for staging data.

## Before public launch

- [ ] Add email verification and password recovery with short-lived, single-use, hashed tokens.
- [ ] Review account enumeration and abuse protection across public and reader routes; current automated throttling focuses on authentication endpoints.
- [ ] Add operational alerting and safe audit-log retention/cleanup.
- [ ] Review Markdown rendering and any future HTML/media embeds for XSS and unsafe URL schemes.
- [ ] Confirm all response headers, cache policy, and public/private visibility transitions with browser tests.
- [ ] Perform a focused security review of authorization, D1 query boundaries, R2 object lifecycle, and session handling.
- [ ] Document production migration, rollback, incident response, and secret rotation; require explicit release approval before deployment.

## Release boundary

The current feature branch and draft PR are development work. Automated CI success does not mean the Worker/API is deployed, staging is provisioned, or production is ready. Production deployment and Cloudflare resource creation require separate approval.
