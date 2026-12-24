---
"@stratum-hq/control-plane": minor
"@stratum-hq/cli": patch
"@stratum-hq/test-utils": patch
---

The control plane does not start without `DATABASE_ADMIN_URL`. `stratum doctor`,
`stratum health` and `stratum db roles` no longer report the legacy switch. An
error message of `assertConfigInheritance` shows both pools.
