---
"@stratum-hq/nestjs": minor
---

Add the option `tenantHeader` to `StratumModule`. With `false`, the guard never reads the tenant from a request header. The guard enforces the option itself, so it works with each SDK of the peer range.
