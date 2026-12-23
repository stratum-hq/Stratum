---
"@stratum-hq/lib": patch
---

Several `migrate()` calls can start on the same empty database at once. Earlier releases failed some of them with a unique violation. `initialize()` can also be called again after it failed; before, it returned the first error until the process restarted.
