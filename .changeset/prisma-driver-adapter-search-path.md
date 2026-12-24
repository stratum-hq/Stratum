---
"@stratum-hq/db-adapters": patch
---

With the `driverAdapter` option, each statement of a tenant client now runs with `search_path` set to the tenant schema, raw SQL included.

- `SchemaPrismaAdapter` sets the tenant schema. `DatabasePrismaAdapter` sets the schema of the `schema` URL parameter, when the URL has one. The path holds that schema only, so name the schema of each other object, such as `public.my_function()`.
- A statement outside `$transaction` runs in a short transaction, so it takes four round trips to PostgreSQL. A statement that cannot run in a transaction, such as `VACUUM`, fails through the client.
- Schema names in raw SQL work as before. A `SET search_path` of your own works inside `$transaction`, until that transaction ends. Outside `$transaction`, it does not change the path of a later statement.
- The `driverAdapter` class needs `connect()`, as `PrismaPg` of `@prisma/adapter-pg` 6.6.0 or later has. Another class fails at its first statement.

The datasource URL form of Prisma 5 and 6 does not change.
