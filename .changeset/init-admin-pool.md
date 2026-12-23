---
"@stratum-hq/cli": patch
---

The code that `stratum init` generates for `@stratum-hq/lib` makes `new Stratum()` with an `adminPool` from `DATABASE_ADMIN_URL` and with `allowLegacyKeyHashes: false`, so it emits no deprecation warning. It stops at start when `DATABASE_ADMIN_URL` is not set. The control role must be applied, and the login in that variable must be a member of it.
