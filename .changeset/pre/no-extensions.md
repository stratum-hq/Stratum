---
"@stratum-hq/db-adapters": major
"@stratum-hq/create": minor
"@stratum-hq/cli": patch
---

Stratum needs no PostgreSQL extension, and no superuser for one.

- `createPglitePool` loads no extension by default. A caller can still pass
  `extensions`. A PGlite data directory that 1.x made needs `ltree` and
  `uuid_ossp`: see the guide "Upgrade to 2.0".
- The SQL files that `@stratum-hq/create` and `stratum scaffold docker` write
  create no extension.
