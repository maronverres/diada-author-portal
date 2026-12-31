# Diada role bootstrap (staging first)

This is a manual, audited operator procedure. Public registration never grants author or master access. Do not put credentials, API tokens, or passwords in this file or in SQL history.

## Safe staging procedure

1. Confirm the target database is the isolated `diada-db-staging`, not production.
2. Register the intended operator through the normal reader registration flow using a dedicated account.
3. Verify the email and account status in staging. Email verification is not implemented yet, so for now verify identity out-of-band before granting access.
4. Use Wrangler with `backend/wrangler.staging.toml` and the staging D1 ID. Run the read-only lookup first:

```sql
SELECT id, email, display_name, account_status
FROM users
WHERE email = 'operator@example.test';
```

5. Confirm exactly one active account matches. Then grant only the needed author role:

```sql
INSERT INTO user_roles (user_id, role_id)
SELECT id, 'role_author'
FROM users
WHERE email = 'operator@example.test'
  AND account_status = 'active'
  AND NOT EXISTS (
    SELECT 1 FROM user_roles
    WHERE user_roles.user_id = users.id
      AND user_roles.role_id = 'role_author'
  );
```

6. Verify assignment:

```sql
SELECT u.email, r.role_key
FROM user_roles ur
JOIN users u ON u.id = ur.user_id
JOIN roles r ON r.id = ur.role_id
WHERE u.email = 'operator@example.test';
```

7. Sign out and sign in again, then verify the author workshop appears and author API operations work. The server role check remains authoritative.

## Removing author access

Run only after verifying the staging DB and target account:

```sql
DELETE FROM user_roles
WHERE role_id = 'role_author'
  AND user_id = (SELECT id FROM users WHERE email = 'operator@example.test');
```

## Master role

Do not grant `role_master` by default. It should be reserved for a separately identified owner/operator after the master tools, re-authentication, audit controls, and recovery process are implemented and reviewed.

## Important limits

- These steps are for staging only until account verification, recovery, audit review, and production security hardening are complete.
- Never grant roles by changing client-side HTML, local storage, request body, or user profile fields.
- Never execute this against production without explicit deployment approval and a documented backup/rollback plan.
