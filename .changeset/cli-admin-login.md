---
"@stratum-hq/cli": minor
---

A command that reads the Stratum tables across tenants needs the admin login.

- `stratum doctor` and `stratum generate api-key` exit with code 1 without
  `DATABASE_ADMIN_URL` or `--admin-database-url`. So does `stratum migrate
  --tenant` in a database that has the Stratum `tenants` table. The admin login
  must be a superuser or a member of the control role.
- `stratum db lock` and `stratum db unlock` are removed.
- `stratum doctor` exits with code 1 when the admin login cannot act as the
  control role, when a Stratum table has no forced row-level security, when a
  Stratum policy is missing or changed, and when a policy reads
  `app.bypass_rls` or calls `stratum_legacy_bypass()`.
- `stratum scan` and `stratum migrate` report a table with such a policy as not
  isolated, and `migrate` refuses it.
