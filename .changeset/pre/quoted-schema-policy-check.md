---
"@stratum-hq/db-adapters": patch
---

The policy check keeps double-quoted identifiers as PostgreSQL prints them.
It accepts the subtree policy when the name of the Stratum schema needs quotes,
for example `"my strat"`.
