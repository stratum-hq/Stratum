---
"@stratum-hq/core": minor
"@stratum-hq/lib": minor
"@stratum-hq/cli": patch
---

Add custom domains for tenants.

- `@stratum-hq/lib` has `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `listTenantDomains`. `exportTenantData` includes the domains of the tenant.
- `@stratum-hq/core` has the type `TenantDomain`, the schema `TenantDomainNameSchema`, and the errors `TenantDomainConflictError` and `TenantDomainNotFoundError`.
- Migration 035 creates the table `tenant_domains`. It has the row-level security of `api_keys`. Run the migrations before you use the new methods.
- `stratum doctor` checks the policies of the new table.
