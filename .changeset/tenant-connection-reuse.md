---
"@stratum-hq/db-adapters": patch
---

A connection whose `ROLLBACK` fails is closed instead of returned to the pool, in `withTenantContext`, `withRlsBypass` and the adapters built on `BaseAdapter`. The caller now gets the error of its own statement.
