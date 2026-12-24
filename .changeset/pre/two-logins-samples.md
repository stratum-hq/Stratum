---
"@stratum-hq/create": patch
"@stratum-hq/cli": patch
"@stratum-hq/db-adapters": patch
"@stratum-hq/lib": patch
---

Samples, generated files and messages show the 2.0 setup with an admin login
and an application login. `stratum init` no longer writes
`allowLegacyKeyHashes: false`, which is the default.
