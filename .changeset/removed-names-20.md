---
"@stratum-hq/core": major
"@stratum-hq/lib": major
"@stratum-hq/sdk": major
"@stratum-hq/control-plane": major
"@stratum-hq/mysql": minor
---

2.0 removes these names. Each one has this replacement:

- `deleteTenant` of `Stratum` and `StratumClient`: `archiveTenant` for a soft
  delete, or `purgeTenant` for a permanent removal. `archiveTenant` of the
  library emits and audits `tenant.archived`, not `tenant.deleted`.
- `TenantEvent.TENANT_PURGED` (`tenant.purged`): none, because it never fired. A
  webhook create or change that names it is a validation error, HTTP 400 in the
  control plane. The audit action `tenant.purged` stays.
- `SUPPORTED_ISOLATION_STRATEGIES_V1`: `SUPPORTED_ISOLATION_STRATEGIES`.
- `createTenantView` and `setTenantSession` of `@stratum-hq/mysql`: the scoped
  methods of `MysqlSharedAdapter`.
- `dropTenantView`: a `DROP VIEW` statement.

`DELETE /api/v1/tenants/:id` keeps its response, webhook event and audit action.
