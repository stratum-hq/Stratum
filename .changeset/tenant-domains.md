---
"@stratum-hq/core": minor
"@stratum-hq/lib": minor
"@stratum-hq/cli": patch
---

Add custom domains for tenants.

- `@stratum-hq/lib` has `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `listTenantDomains`. `exportTenantData` includes the domains of the tenant.
- `@stratum-hq/core` has the type `TenantDomain`, the schema `TenantDomainNameSchema`, and the errors `TenantDomainConflictError` and `TenantDomainNotFoundError`.
- Migration 035 creates the table `tenant_domains`. It has the row-level security of `api_keys`. If your Stratum schema has a table of your own with this name, rename it first.
- Run the migrations before you deploy this version: `exportTenantData` reads the new table. If the login of your `Stratum` instance does not own the tables and you use no `adminPool`, grant it `SELECT, INSERT, UPDATE, DELETE` on `tenant_domains`.
- Migration 035 applies the control role again, as `stratum db roles --apply` does. On every Stratum table it drops the policies that Stratum did not create, and creates the Stratum policies again. If you added a policy of your own, for example for a reporting login, create it again after the migration.
- `stratum doctor` checks the policies of the new table.
