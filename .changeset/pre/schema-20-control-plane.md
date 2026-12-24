---
"@stratum-hq/control-plane": major
---

The control plane uses `@stratum-hq/lib` 2.0. At its start it migrates the
database to the 2.0 schema.

- It needs PostgreSQL 16 or later, and a database with each 1.11 migration that
  is ready for 2.0. Without that, it does not start and changes nothing.
- The login that migrates must be able to act as the control role. Set
  `DATABASE_ADMIN_URL` to the admin login.
- Tenants in responses no longer contain `ancestry_ltree`.
