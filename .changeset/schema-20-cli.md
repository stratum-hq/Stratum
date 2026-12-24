---
"@stratum-hq/cli": minor
---

The CLI works on the 2.0 schema. It no longer has the readiness checks for the
upgrade. On a 1.x schema, `stratum doctor` exits with code 1 and names the
command: `npx @stratum-hq/cli@0.12 doctor --target 2.0`.
`stratum doctor --target 2.0` does the same.

- `stratum health` no longer requires the extensions `ltree` and `uuid-ossp`. It
  fails on a server below PostgreSQL 16.
- `stratum db lock` and `db unlock` exit with code 1 on a 2.0 schema, which has
  no legacy switch.
- On a 2.0 schema, a command that reads across tenants needs a superuser or a
  member of the control role.
