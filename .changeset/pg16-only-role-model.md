---
"@stratum-hq/lib": minor
"@stratum-hq/cli": patch
---

`bootstrapRolesSql()` and the SQL of `stratum db roles` first refuse a server
below PostgreSQL 16, with a message that states the version of the server. The
role model has no other code for older servers. With `psql`, add
`-v ON_ERROR_STOP=1`, so that `psql` stops at the first error.

`@stratum-hq/lib` exports `meetsServerVersion()`, which `stratum health` uses.
