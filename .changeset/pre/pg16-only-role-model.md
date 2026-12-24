---
"@stratum-hq/lib": minor
"@stratum-hq/cli": patch
---

`bootstrapRolesSql()` and the SQL of `stratum db roles` first refuse a server
below PostgreSQL 16, with a message that states the version of the server. The
role model has no other code for older servers.

`stratum db roles` prints its SQL in one transaction, so a failed statement
changes nothing also with `psql`. `stratum doctor` fails on a server below
PostgreSQL 16.
