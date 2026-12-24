---
"@stratum-hq/cli": minor
---

The CLI works on the 2.0 schema. It no longer has the readiness checks for the
upgrade. On a 1.x schema, `stratum doctor` exits with code 1 and names the
command: `npx @stratum-hq/cli@0.12 doctor --target 2.0`.
`stratum doctor --target 2.0` does the same.

- `stratum health` no longer requires the extensions `ltree` and `uuid-ossp`. It
  fails on a server below PostgreSQL 16.
