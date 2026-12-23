---
"@stratum-hq/lib": minor
---

Record and purge the custom domains of a tenant.

- `addTenantDomain`, `verifyTenantDomain` and `removeTenantDomain` take an optional `audit` argument. They write the audit actions `tenant_domain.added`, `tenant_domain.verified` and `tenant_domain.removed`.
- `purgeTenant` removes the custom domains of the tenant.
