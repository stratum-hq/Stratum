---
"@stratum-hq/react": patch
---

The tenant trees, the tenant switchers and `useTenantTree` load every tenant, and show a tenant whose parent is not in the result at the top level. Without `rootId`, they showed only the first 50 tenants and left out each one whose parent was not among those.
