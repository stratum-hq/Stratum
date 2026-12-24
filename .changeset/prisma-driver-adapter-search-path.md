---
"@stratum-hq/db-adapters": minor
---

With the `driverAdapter` option, each statement of a Prisma tenant client now runs with `search_path` set to the tenant schema, raw SQL included.

- `SchemaPrismaAdapter` sets the tenant schema. `DatabasePrismaAdapter` sets the schema of the `schema` URL parameter, when the URL has one.
- The new option `extraSearchPath` of both adapters names schemas to search after that schema, as the option of `SchemaRawAdapter` does.
- By default the path holds that schema only. So name the schema of each other object in raw SQL, such as `public.my_function()`. A function in another schema whose body uses names without a schema resolves them on this path.
- A model query is concerned too when it needs an operator or a type function of an extension in another schema. With a `Citext` column and the extension in `public`, the comparison is then case-sensitive, and PostgreSQL gives no error. Set `extraSearchPath: ["public"]`.
- A statement outside `$transaction` runs in a short transaction, so it takes four round trips to PostgreSQL. A statement that cannot run in a transaction, such as `VACUUM`, or a `CALL` or `DO` block that contains `COMMIT` or `ROLLBACK`, fails through the client.
- A connection of a Prisma transaction goes back to its pool only after a `COMMIT` or `ROLLBACK` that succeeds.
- A `SET search_path` of your own works inside `$transaction`, until that transaction ends. Outside `$transaction`, it does not change the path of a later statement.
- The `driverAdapter` class needs `connect()`, as `PrismaPg` of `@prisma/adapter-pg` 6.6.0 or later has. Another class fails at its first statement.

The datasource URL form of Prisma 5 and 6 does not change.
