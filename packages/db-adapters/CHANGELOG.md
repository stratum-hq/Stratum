# @stratum-hq/db-adapters

## 2.0.0

### Major Changes

- f3832c1: `withRlsBypass` is removed. Run cross-tenant work on a pool whose login is a
  member of the control role.

  `createPolicy`, `createIsolationPolicy` and `migrateTable` refuse a table with a
  policy that reads `app.bypass_rls` or calls `stratum_legacy_bypass()`. The
  `STRATUM_GUC_BYPASS_POLICY` process warning and `tablePolicyWarnings` are
  removed, and `permissivePolicyIssue` reports such a policy.

- 8c950c1: Stratum needs no PostgreSQL extension, and no superuser for one.

  - `createPglitePool` loads no extension by default. A caller can still pass
    `extensions`. A PGlite data directory that 1.x made needs `ltree` and
    `uuid_ossp`: see the guide "Upgrade to 2.0".
  - The SQL files that `@stratum-hq/create` and `stratum scaffold docker` write
    create no extension.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- e7a6d3a: The peer ranges now accept only versions that CI tests.

  - `@stratum-hq/nestjs`: `@nestjs/common` and `@nestjs/core` `^11.0.0 || ^12.0.0` (was `>=10.0.0`).
  - `@stratum-hq/hono`: `hono` `^4.0.0 || ^5.0.0` (was `>=4.0.0`). The types of the package fit Hono 4 and 5.
  - `@stratum-hq/db-adapters`: `drizzle-orm` `>=0.45.2 <1.0.0` (was `>=0.29.0`).
  - `@stratum-hq/mysql`: `knex` `^3.0.1` (was `>=3.0.0`). The published package of Knex 3.0.0 does not load.
  - `@stratum-hq/create`: a new Hono project uses Hono 5, and a new NestJS project uses NestJS 12.

- e7a6d3a: The peer range of `@electric-sql/pglite` is now `^0.6.0`. A data directory that
  PGlite 0.4 made does not open in 0.6: see the guide "Upgrade to 2.0".
- 87e4080: The Prisma adapters support Prisma 7 only. Upgrade a Prisma 5 or 6 project to
  Prisma 7 first.

  - The last argument of `SchemaPrismaAdapter` and `DatabasePrismaAdapter` is now a
    required options object, with the `driverAdapter` option. The form with only a
    datasource URL, and a number of clients as the last argument, do not exist. Use
    `{ driverAdapter: PrismaPg, maxClients }`.
  - Each statement of a tenant client of `SchemaPrismaAdapter` runs with
    `search_path` set to the tenant schema, so raw SQL uses it. The clients of
    `DatabasePrismaAdapter` do the same when the URL has a `schema` parameter. A
    statement outside a transaction takes four round trips.
  - The option `extraSearchPath` of both adapters names schemas to search after
    that schema, for example `["public"]` for a `@db.Citext` column. By default
    the path holds the tenant schema only.
  - A connection of a Prisma transaction goes back to its pool only after a
    `COMMIT` or `ROLLBACK` that succeeds, and a transaction has one end.
  - A client without `$extends`, such as a Prisma 8 client, gets an error that
    names Prisma 7, before any query.
  - `stratum init` and `stratum scaffold prisma` write a Prisma 7 client, and name
    major version 7 in the install commands.
  - The install commands of `stratum init` and `stratum scaffold prisma` name each
    package that the written files import.
  - In a Next.js project, the two commands write the import of the Prisma client
    without `.js`.
  - In a project on a Prisma major version other than 7, `stratum init` and
    `stratum scaffold prisma` link the page to follow and name no Prisma package
    in the install commands.

- 87e4080: 2.0 removes these names. Each one has this replacement:

  - `SequelizeAdapter` and `sequelizeWithTenantScope`: a Sequelize transaction that
    sets `app.current_tenant_id`, as the
    [migration guide](https://docs.stratum-hq.org/guides/v2-migration/#replace-the-sequelize-adapter)
    shows. Pass the transaction to each query and model method.
  - `drizzleWithTenantScope`: `drizzleWithTenant`.
  - `withSchemaTenant`: `SchemaPrismaAdapter`.

### Patch Changes

- f3832c1: The policy check keeps double-quoted identifiers as PostgreSQL prints them.
  It accepts the subtree policy when the name of the Stratum schema needs quotes,
  for example `"my strat"`.
- f3832c1: Samples, generated files and messages show the 2.0 setup with an admin login
  and an application login. `stratum init` no longer writes
  `allowLegacyKeyHashes: false`, which is the default.
- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0

## 2.0.0-rc.1

### Major Changes

- f3832c1: `withRlsBypass` is removed. Run cross-tenant work on a pool whose login is a
  member of the control role.

  `createPolicy`, `createIsolationPolicy` and `migrateTable` refuse a table with a
  policy that reads `app.bypass_rls` or calls `stratum_legacy_bypass()`. The
  `STRATUM_GUC_BYPASS_POLICY` process warning and `tablePolicyWarnings` are
  removed, and `permissivePolicyIssue` reports such a policy.

- 8c950c1: Stratum needs no PostgreSQL extension, and no superuser for one.

  - `createPglitePool` loads no extension by default. A caller can still pass
    `extensions`. A PGlite data directory that 1.x made needs `ltree` and
    `uuid_ossp`: see the guide "Upgrade to 2.0".
  - The SQL files that `@stratum-hq/create` and `stratum scaffold docker` write
    create no extension.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- e7a6d3a: The peer ranges now accept only versions that CI tests.

  - `@stratum-hq/nestjs`: `@nestjs/common` and `@nestjs/core` `^11.0.0 || ^12.0.0` (was `>=10.0.0`).
  - `@stratum-hq/hono`: `hono` `^4.0.0 || ^5.0.0` (was `>=4.0.0`). The types of the package fit Hono 4 and 5.
  - `@stratum-hq/db-adapters`: `drizzle-orm` `>=0.45.2 <1.0.0` (was `>=0.29.0`).
  - `@stratum-hq/mysql`: `knex` `^3.0.1` (was `>=3.0.0`). The published package of Knex 3.0.0 does not load.
  - `@stratum-hq/create`: a new Hono project uses Hono 5, and a new NestJS project uses NestJS 12.

- e7a6d3a: The peer range of `@electric-sql/pglite` is now `^0.6.0`. A data directory that
  PGlite 0.4 made does not open in 0.6: see the guide "Upgrade to 2.0".
- 87e4080: The Prisma adapters support Prisma 7 only. Upgrade a Prisma 5 or 6 project to
  Prisma 7 first.

  - The last argument of `SchemaPrismaAdapter` and `DatabasePrismaAdapter` is now a
    required options object, with the `driverAdapter` option. The form with only a
    datasource URL, and a number of clients as the last argument, do not exist. Use
    `{ driverAdapter: PrismaPg, maxClients }`.
  - Each statement of a tenant client of `SchemaPrismaAdapter` runs with
    `search_path` set to the tenant schema, so raw SQL uses it. The clients of
    `DatabasePrismaAdapter` do the same when the URL has a `schema` parameter. A
    statement outside a transaction takes four round trips.
  - The option `extraSearchPath` of both adapters names schemas to search after
    that schema, for example `["public"]` for a `@db.Citext` column. By default
    the path holds the tenant schema only.
  - A connection of a Prisma transaction goes back to its pool only after a
    `COMMIT` or `ROLLBACK` that succeeds, and a transaction has one end.
  - A client without `$extends`, such as a Prisma 8 client, gets an error that
    names Prisma 7, before any query.
  - `stratum init` and `stratum scaffold prisma` write a Prisma 7 client, and name
    major version 7 in the install commands.
  - The install commands of `stratum init` and `stratum scaffold prisma` name each
    package that the written files import.
  - In a Next.js project, the two commands write the import of the Prisma client
    without `.js`.
  - In a project on a Prisma major version other than 7, `stratum init` and
    `stratum scaffold prisma` link the page to follow and name no Prisma package
    in the install commands.

- 87e4080: 2.0 removes these names. Each one has this replacement:

  - `SequelizeAdapter` and `sequelizeWithTenantScope`: a Sequelize transaction that
    sets `app.current_tenant_id`, as the
    [migration guide](https://docs.stratum-hq.org/guides/v2-migration/#replace-the-sequelize-adapter)
    shows. Pass the transaction to each query and model method.
  - `drizzleWithTenantScope`: `drizzleWithTenant`.
  - `withSchemaTenant`: `SchemaPrismaAdapter`.

### Patch Changes

- f3832c1: The policy check keeps double-quoted identifiers as PostgreSQL prints them.
  It accepts the subtree policy when the name of the Stratum schema needs quotes,
  for example `"my strat"`.
- f3832c1: Samples, generated files and messages show the 2.0 setup with an admin login
  and an application login. `stratum init` no longer writes
  `allowLegacyKeyHashes: false`, which is the default.
- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0-rc.1

## 1.8.0

### Minor Changes

- fda54e1: With the `driverAdapter` option, each statement of a Prisma tenant client now runs with `search_path` set to the tenant schema, raw SQL included.

  - `SchemaPrismaAdapter` sets the tenant schema. `DatabasePrismaAdapter` sets the schema of the `schema` URL parameter, when the URL has one.
  - The new option `extraSearchPath` of both adapters names schemas to search after that schema, as the option of `SchemaRawAdapter` does.
  - By default the path holds that schema only. So name the schema of each other object in raw SQL, such as `public.my_function()`. A function in another schema whose body uses names without a schema resolves them on this path.
  - A model query is concerned too when it needs an operator or a type function of an extension in another schema. With a `Citext` column and the extension in `public`, the comparison is then case-sensitive, and PostgreSQL gives no error. Set `extraSearchPath: ["public"]`.
  - A statement outside `$transaction` runs in a short transaction, so it takes four round trips to PostgreSQL. A statement that cannot run in a transaction, such as `VACUUM`, or a `CALL` or `DO` block that contains `COMMIT` or `ROLLBACK`, fails through the client.
  - A connection of a Prisma transaction goes back to its pool only after a `COMMIT` or `ROLLBACK` that succeeds.
  - A `SET search_path` of your own works inside `$transaction`, until that transaction ends. Outside `$transaction`, it does not change the path of a later statement.
  - The `driverAdapter` class needs `connect()`, as `PrismaPg` of `@prisma/adapter-pg` 6.6.0 or later has. Another class fails at its first statement.

  The datasource URL form of Prisma 5 and 6 does not change.

## 1.7.0

### Minor Changes

- 9800081: Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.

### Patch Changes

- 9800081: `createSchemaTenantPool` now returns the type `SchemaTenantPool`, whose `query(text, values)` agrees with the behavior at run time. Before, the type was `SchemaRawAdapter`, and a correct call gave a type error. Code that gives the result an explicit type `SchemaRawAdapter` must use `SchemaTenantPool`.
- Updated dependencies [9800081]
- Updated dependencies [02912fb]
  - @stratum-hq/core@1.9.0

## 1.6.2

### Patch Changes

- `createIsolationPolicy` and `migrateTable` refuse a table that already has a policy that does not filter by tenant, as `createPolicy` does.
- `DatabasePoolManager` survives a server restart or failover that closes idle connections. The next query for that tenant opens a new connection. Earlier releases let the pool's `error` event end the Node process.
- `query()` on a `sequelizeWithTenantScope` instance uses the transaction you pass in `options.transaction`, with the tenant set on it. Earlier releases ran the query in a transaction of its own, so a write survived a rollback of yours.
- `createTenantPool(pool, contextFn).query(text, values?)` now has the type of the documented call, and the return type is exported as `TenantPool`. Earlier releases declared a tenant ID as the first argument, so `tenantPool.query("SELECT ...")` was a type error, and a call that compiled sent the tenant ID as the SQL text.
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
  - @stratum-hq/core@1.8.1

## 1.6.1

### Patch Changes

- 5adbdfa: `$transaction` on a `prismaWithTenant` client is one transaction, in the callback form and the array form. Earlier releases committed each operation on its own, so writes survived a rollback.
- A connection whose `ROLLBACK` fails is closed instead of returned to the pool, in `withTenantContext`, `withRlsBypass` and the adapters built on `BaseAdapter`. The caller now gets the error of its own statement.

## 1.6.0

### Minor Changes

- 75e877f: Support Prisma 7 in `SchemaPrismaAdapter` and `DatabasePrismaAdapter`. Prisma 7 removed the `datasources` option of the `PrismaClient` constructor and ignores a `schema` parameter in the connection URL. Give the adapters a driver adapter class as a new options argument: `new SchemaPrismaAdapter(PrismaClient, url, { driverAdapter: PrismaPg })` and `new DatabasePrismaAdapter(poolManager, PrismaClient, url, { driverAdapter: PrismaPg })`. Each tenant client then connects through `new PrismaPg({ connectionString }, { schema })`. The Prisma 5 and 6 form is unchanged. If a Prisma 7 client is given in that form, `getClient` throws an error that names the `driverAdapter` option. The Prisma helpers now support Prisma 5, 6 and 7.

## 1.5.1

### Patch Changes

- 92d8c9c: `DatabasePoolManager` now sets each tenant's database name in a `connectionString` given in `baseConnectionConfig`, checks the result by parsing it as pg does, and refuses a `connectionString` it cannot set the name in. The error lists the supported forms (GHSA-r5mc-55fv-2cvp). `pg-connection-string` is now a direct dependency; it was already installed through `pg`.
- 0f7fdc6: The Prisma helpers now accept a generated `PrismaClient` from Prisma 5 and Prisma 6 without a cast. Before, `prismaWithTenant(prisma, ...)` failed to compile with TS2345, so the Prisma presets of `@stratum-hq/create` failed `next build` and `tsc`. `prismaWithTenant`, `PrismaAdapter.withTenant`, `SchemaPrismaAdapter.getClient` and `DatabasePrismaAdapter.getClient` now return the type of your client, so calls such as `tenantPrisma.order.findMany()` are type-checked. Runtime behavior does not change.

## 1.5.0

### Minor Changes

- 99437c5: Support for the control role of `@stratum-hq/lib` migration 032 (GHSA-mg93-96h7-h9fq).

  - `createPolicy` accepts a `stratum_control_plane` policy only when it applies to exactly the control role (`controlRole` option, default `stratum_control`), recognizes the migration 032 legacy form, and emits a `STRATUM_GUC_BYPASS_POLICY` process warning for a policy that checks `app.bypass_rls` directly.
  - `withRlsBypass` is deprecated and emits a one-time deprecation warning. It will be removed in 2.0.
  - The PGlite guide shows `adminPool` with a restricted application pool.

- 99437c5: Exports the policy checks that `createPolicy` uses: `tablePolicyIssues`, `tablePolicyWarnings`, `permissivePolicyIssue`, `isControlPlanePolicy`, `DEFAULT_CONTROL_ROLE` and the `PolicyRow` type. `@stratum-hq/cli` now uses them, so both apply the same rules (GHSA-mg93-96h7-h9fq).

### Patch Changes

- 99437c5: Correct the doc comments of the Sequelize and Drizzle tenant-scope wrappers: with an empty tenant ID they throw, they do not forward the query unwrapped. Behavior is unchanged. (#477)
- 99437c5: `createPolicy()`, `isRLSEnabled()` and `listTenantSchemas()` harden their catalog lookups (GHSA-mg93-96h7-h9fq).
- 99437c5: README corrections (#476). lib: the usage metering link works on npm. control-plane: how to start it from an npm install, the health check at `/api/v1/health`, the OpenAPI URLs, and how to create the first admin key. db-adapters: the Sequelize wrapper scopes `query()` only. hono: the quick start defines `sdkClient`. mysql: the TypeORM subscriber reads the tenant from the `@stratum-hq/sdk` context, set with `runWithTenantContext` outside the SDK middleware. compliance: links to its new documentation page.
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
  - @stratum-hq/core@1.6.0

## 1.4.0

### Minor Changes

- 0c2ef75: Add a PGlite adapter at `@stratum-hq/db-adapters/pglite`. `createPglitePool()` returns a `pg.Pool`-compatible object over one PGlite instance, so `@stratum-hq/lib` runs in Node or in the browser without a database server. `createRestrictedPool()` runs queries as a role that is not a superuser, so row-level security applies. The restricted role is a test and demo convenience, not a security boundary: any query can leave it with `RESET ROLE`. `@electric-sql/pglite` is an optional peer dependency. The adapter has one connection and runs queries one at a time. Releasing a client rolls back a transaction it left open and resets the session settings and the role.
- 0c2ef75: Add an opt-in subtree read scope to row-level security. A tenant context in the subtree scope reads the rows of its tenant and of every descendant. Writes stay limited to the exact tenant. The default scope does not change.

  - `@stratum-hq/lib`: migration 031 adds the function `stratum_subtree_tenant_ids()` and a `tenant_subtree_read` policy, for `SELECT` only, to exactly these tables: `config_entries` (rows with `sensitive = false` only), `permission_policies`, `abac_policies`, `roles`, `principal_roles`, `audit_logs`, `usage_events`, `consent_records`, `webhook_events`, `webhook_deliveries` and `tenants`. Credential-bearing rows stay exact-tenant: `api_keys`, `webhooks` and sensitive `config_entries` rows get no subtree read. `SELECT ... FOR UPDATE` and `FOR SHARE` in the subtree scope return the exact tenant's rows only. The function runs once per policy reference in a statement and its cost grows with the subtree, so each table needs an index on `tenant_id`. Migration 031 also refuses a change to the tree columns of `tenants` (`parent_id`, `ancestry_path`, `depth`, `ancestry_ltree`) unless the session has the RLS bypass, which the library's tree operations use, so a move through `moveTenant` changes the subtree at once and a tenant context cannot move itself. It pins the `search_path` of its functions, and of the parent cycle guard of migration 029, with `pg_temp` last. `runScopedJob` takes `{ scope: "subtree" }`.
  - `@stratum-hq/db-adapters`: `setTenantContext` and `withTenantContext` take `{ scope: "exact" | "subtree" }`. `createPolicy` and `createIsolationPolicy` take `{ subtreeRead: true }`. `dropPolicy` also drops `tenant_subtree_read`. The policy check accepts the subtree policy form when the function is unqualified or qualified with the schema of the `tenants` table.
  - `@stratum-hq/cli`: the policy check that `doctor`, `scan`, `migrate` and `health` use counts a table with the subtree policy as isolated when the function is unqualified or qualified with `public`, the schema the check reads.

### Patch Changes

- b737034: Improve the npm metadata so that npm search finds the packages. Each `description` now starts with the problem the package solves. Each package carries the same multi-tenancy keywords, including `multitenancy`. The `homepage` field now points at the package's page on https://docs.stratum-hq.org instead of a GitHub folder. The first lines of each README link the documentation. No code changes.
- a1bd9aa: Replace em dashes in user-visible text with ordinary punctuation. This touches READMEs, package descriptions, CLI output, control plane startup log messages, the text that `@stratum-hq/create` writes into generated projects, and the assertion messages in `@stratum-hq/test-utils`. The CLI `health` and `migrate` tables now print `no` instead of a dash for an unset flag. No behavior changes.
- Updated dependencies [b737034]
- Updated dependencies [a1bd9aa]
  - @stratum-hq/core@1.5.1

## 1.3.0

### Minor Changes

- 2930b1a: `createPolicy` now checks every permissive policy on the table, and that an existing `tenant_isolation` policy applies to PUBLIC, and throws instead of adding or keeping a policy when any of them does not filter by tenant. `isRLSEnabled` now reports on the table the name resolves to, schema included, and rejects invalid table names (GHSA-v3rm-2g9r-cgfg).

## 1.2.0

### Minor Changes

- 9ed3e01: The per-tenant pool managers no longer create duplicate connections or close connections in use.

  **Action required:** if you call `DatabasePoolManager.getPool`, `MongoPoolManager.getClient` or `MongoDatabaseAdapter.getDatabase` directly, you must call the matching `releasePool`, `releaseClient` or `releaseDatabase` once for each call, when you no longer use the result. Put the release in a `finally` block. If you do not release, the manager never evicts that pool or client, and it stays open until `closePool`/`closeClient` or `closeAll`. `DatabaseRawAdapter` does this for you.

  - Concurrent first requests for one tenant now share one pool (`DatabasePoolManager`) or one client (`MongoPoolManager`). Before, each request could create its own, and the extra ones stayed open.
  - `getPool` and `getClient` now hold the pool or client until the caller calls the new `releasePool` or `releaseClient`. Eviction skips a held entry, so the count can go above `maxPools` or `maxClients` while every entry is in use.
  - `MongoDatabaseAdapter` has a new `releaseDatabase(slug)`. Call it once for each `getDatabase(slug)`.
  - Without a `regionId`, `releasePool(slug)` also releases the one region-prefixed pool for that slug, as `closePool(slug)` does. If the slug has pools in more than one region, it releases nothing. Pass the `regionId` in that case.
  - A release for a pool or client that `closePool`, `closeClient` or `closeAll` removed no longer releases the new pool or client for the same tenant.
  - If closing an evicted pool or client fails, the request that caused the eviction no longer fails. The manager ignores that error, as the idle check does.
  - `MongoPoolManager` now applies `idleTimeoutMs`. It closes a client that no caller holds after the client stays unused for longer than that time. `0` or `Infinity` turns the idle check off. A negative value or `NaN` throws a `RangeError`.

### Patch Changes

- b47f84f: Declare sibling `@stratum-hq/*` dependencies with caret ranges instead of `"*"` or `>=`. An install now gets a sibling version that has the API the package calls, and never a future major version.
- e7e7b74: Every `tenant_isolation` policy that Stratum generates now reads the tenant with `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`, the same form as the policies in Stratum's own migrations. This applies to `createPolicy` and `createIsolationPolicy` in `@stratum-hq/db-adapters`, to `stratum migrate` and the SQL from `stratum scan --generate`, and to `setupRLSForTable` in the control plane.

  On a pooled connection, the setting reads as `''` after the transaction that set it ends. Before, a query on that connection with no tenant context failed with `invalid input syntax for type uuid: ""`. Now the query returns no rows.

  Policies that already exist in a database do not change. To update one, drop it and create it again with the new expression.

- 9ed3e01: `SchemaRawAdapter.executeWithTenantContext` now releases the connection when `ROLLBACK` or `RESET search_path` fails. Before, a failed RESET skipped `client.release()`, so the pool lost the connection. A failed ROLLBACK or RESET also replaced the result or the original error. Now the adapter keeps the result or the original error, and pg-pool removes the connection from the pool instead of reusing it.

  `DatabaseRawAdapter.executeWithTenantContext` now does the same when `ROLLBACK` fails: it rethrows the original error and pg-pool removes the connection from the pool.

- Updated dependencies [7e9ebcf]
- Updated dependencies [329cb16]
- Updated dependencies [e7e7b74]
- Updated dependencies [329cb16]
- Updated dependencies [cd7b950]
- Updated dependencies [694a3d3]
- Updated dependencies [694a3d3]
  - @stratum-hq/core@1.4.0

## 1.1.0

### Minor Changes

- dca0826: Harden tenant isolation in the schema-per-tenant and database-per-tenant strategies and the Prisma and Drizzle adapters (GHSA-jhhc-cm2c-jh27). Behavior change: the schema-per-tenant `search_path` is now the tenant schema alone, without `public`; queries that call extension functions or types from another schema must schema-qualify them or opt that schema in with the new `extraSearchPath` option.

### Patch Changes

- 9de2ddb: Republish so the README on npm matches the 1.0 API. The 1.0.0 README showed the pre-1.0 names `withTenant`, `withDrizzleTenant` and `withTenantScope`; the package exports `prismaWithTenant`, `drizzleWithTenant` and `sequelizeWithTenantScope`.
- Updated dependencies [dca0826]
  - @stratum-hq/core@1.3.0

## 1.0.0

### Major Changes

- c17b1a5: Give the `@stratum-hq/db-adapters` barrel one consistent naming scheme for the tenant-context helpers (#219, from the #133 v1.0 surface review).

  The barrel previously exposed the same "run in tenant context" concept under colliding names patched over with `as` aliases. The 1.0 names use an `<orm>` prefix so no export is an alias workaround:
  - `withTenant` (Prisma) -> `prismaWithTenant`
  - `withDrizzleTenant` -> `drizzleWithTenant`
  - `withTenantScope` (Sequelize) -> `sequelizeWithTenantScope`
  - `withDrizzleTenantScope` -> `drizzleWithTenantScope`
  - `enableRLSMigration` (migration helper) -> `enableRLSForMigration` (distinct from the runtime `enableRLS`)

  Behavior is identical; only the exported names change. The `@stratum-hq/cli` and `@stratum-hq/create` scaffolding templates emit the new `prismaWithTenant` name. Update your imports to the new names.

### Patch Changes

- b55ae70: Correct and complete package metadata for the npm registry listing.

  Every published package now declares `license` (MIT), `author`, `homepage`, and
  `bugs`. Runtime packages declare `engines` (Node >=20) to match the project's
  support policy; this fixes `@stratum-hq/cli`, which previously declared Node >=18.
  `@stratum-hq/mysql` and `@stratum-hq/mongodb` gain the `keywords` array they were
  missing. No runtime code changes.

- 4adcbb5: Stop shipping test files in published tarballs. tsc-built packages now exclude **tests** directories and .test/.spec files from compilation, so dist and the tarball contain only real package output. The create package, which ships source for its ./matrix export, excludes tests via .npmignore instead. The vitest runner is unaffected and still runs tests from src.
- Updated dependencies [b55ae70]
- Updated dependencies [c17b1a5]
- Updated dependencies [c17b1a5]
- Updated dependencies [5e87692]
- Updated dependencies [4adcbb5]
- Updated dependencies [c17b1a5]
  - @stratum-hq/core@1.0.0

## 0.4.0

### Minor Changes

- 523abeb: Enforce the `SHARED_RLS` isolation strategy with real Postgres row-level security.

  Migration `019_rls_policies.sql` enables `ROW LEVEL SECURITY` (with `FORCE`) and a
  tenant-isolation policy on every tenant-scoped shared-schema table, so tenant
  isolation is enforced by the database as a second layer independent of the
  application's `WHERE tenant_id` filters. Context is set per transaction with
  `SET LOCAL` (`app.current_tenant_id`), and a `withRlsBypass` helper (new, exported
  from `@stratum-hq/db-adapters` alongside `withTenantContext`) provides the audited
  system path for control-plane cross-tenant operations.

  Rollout note: after this migration runs, any client connecting as a non-superuser,
  non-`BYPASSRLS` role must set the tenant context (`withTenantContext`) or use a
  bypass, or its direct queries against the protected tables return zero rows. Do not
  enable this against a shared database until every direct client has adopted the
  tenant-context helper. See `docs/adr/0001-postgres-rls-defense-in-depth.md`.

## 0.3.1

### Patch Changes

- abc555d: Fix encryption key rotation to re-encrypt every sensitive row exactly once. Rotation now walks config entries and webhook secrets with a keyset cursor over the primary key, so datasets larger than a single batch are rotated fully and correctly instead of stalling after the first batch.

  Validate the tenant slug in `setSchemaSearchPath` before it is used to build the schema identifier, matching the other schema-isolation adapters. Identifiers outside the canonical slug charset are now rejected rather than interpolated into the search-path statement.

## 0.3.0

### Minor Changes

- Security hardening release plus ecosystem polish: NestJS ALS context-leak fix, SSRF-safe webhook validation, production JWT/HKDF enforcement, fail-closed ORM adapters, SHA-pinned CI (#84); `create --preset` architecture with ORM-aware generators and Stack Wizard (#85); scaffolded projects now target Next 15 / React 19 / NestJS 11; MIT LICENSE and READMEs shipped in every package; dependency security bumps across the workspace.

### Patch Changes

- Updated dependencies
  - @stratum-hq/core@0.3.0

## 0.2.4

### Patch Changes

- Security hardening: fix NestJS tenant context leak, SSRF bypass in webhook delivery, RLS session scoping, fail-closed DB adapters, JWT secret hardening, tenant endpoint scoping, Knex INSERT injection, GitHub Actions pinning
