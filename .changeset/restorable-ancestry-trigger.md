---
"@stratum-hq/lib": patch
---

Migration 034 changes a trigger on `tenants` so that `pg_restore` can create it. Dumps of a database at migration 024 or later failed to restore, or restored without the trigger when `--exit-on-error` was not set. Take a new backup after you migrate.
