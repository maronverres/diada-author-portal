# Diada API staging runbook

Status: preparation only. No Worker deployment, no D1 migration on remote, no production changes.

## Goals
- Validate the Worker and reader/account flows in an isolated Cloudflare environment.
- Keep production website, production Worker, and production D1 untouched.
- Use only a separate staging Worker and a separate staging D1 database.

## Resource naming
- Worker: `diada-api-staging`
- D1: `diada-db-staging`
- Worker secret/config: `APP_ORIGIN` set to the exact staging website origin; no wildcard.
- Website API base: staging Worker URL only, configured in a staging copy/branch.

Do not reuse production D1 ID or production Worker route for staging.

## Before provisioning
1. Confirm Cloudflare account access and whether staging site origin is available.
2. Create a separate D1 database named `diada-db-staging` in EU jurisdiction.
3. Set staging D1 binding in a staging-only Wrangler config; do not overwrite `backend/wrangler.toml` production candidate binding.
4. Configure `APP_ORIGIN` with the exact HTTPS staging site origin.
5. Check CORS response for the staging origin, credentials, and allowed `x-diada-session` header.
6. Apply migrations to staging D1 only, then verify table list and migration history.

## Read-only automated smoke test

After a staging Worker and test site exist, run the GitHub Actions workflow [Diada staging smoke test](../.github/workflows/diada-staging-smoke.yml) manually and provide the staging API HTTPS URL and exact site origin. It checks health, public lore visibility, unauthenticated route protection, credentialed CORS preflight, and rejection of a foreign Origin. It does not create accounts, edit lore, migrate a remote database, or deploy anything.

The workflow refuses HTTP and API hosts that don't look like staging (a hostname containing `staging` or a `workers.dev` URL). Confirm the entered URL is the isolated test Worker before starting it.

## Author-role bootstrap

Use [ROLE_BOOTSTRAP.md](ROLE_BOOTSTRAP.md) to grant a dedicated staging test account the author role after normal reader registration. Never assign roles through the client. Do not grant master role during this stage.

## Test checklist
- `GET /api/health` responds with expected health payload (covered by smoke test).
- Public lore API returns no draft/private/non-canon records.
- Reader registration creates reader role only and cookie-mode response does not return a bearer token.
- Cookie is Secure, HttpOnly, SameSite=None, Path=/api; browser can use it over HTTPS.
- `GET /api/auth/me` restores the session after reload.
- Invalid origin / missing cookie-mode marker on state-changing cookie request returns 403.
- Logout revokes server-side session and clears cookie; subsequent /me returns 401.
- User A cannot read or mutate User B progress, favorites, history, notes, or collections.
- Author routes return 403 for reader accounts; only manually role-granted test author can edit/publish.
- Published public canon is visible in the staging atlas; drafts and private lore stay hidden.
- Verify mobile viewport and browser console/network errors.

## Stop / rollback
- If any test fails, stop and fix on feature branch; don't copy staging data into production.
- Disable staging Worker route or remove staging-only configuration if the environment behaves unexpectedly.
- No production migration, merge to main, domain routing, or public deployment without explicit user approval.

## Known prerequisites / gaps
- Remote staging provisioning/deployment has not been performed.
- Need a staging site origin and Cloudflare permissions.
- Email verification, password recovery, account deletion, full security review and browser E2E suite are not complete.
- Cross-site cookie behavior may be restricted by browser privacy settings; prefer site and API under the same registrable domain or same-site reverse proxy.
