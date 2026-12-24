---
"@stratum-hq/db-adapters": major
---

2.0 removes these names. Each one has this replacement:

- `SequelizeAdapter` and `sequelizeWithTenantScope`: a Sequelize transaction that
  sets `app.current_tenant_id`, as the
  [migration guide](https://docs.stratum-hq.org/guides/v2-migration/#replace-the-sequelize-adapter)
  shows. Pass the transaction to each query and model method.
- `drizzleWithTenantScope`: `drizzleWithTenant`.
- `withSchemaTenant`: `SchemaPrismaAdapter`.
