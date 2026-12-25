# @stratum-hq/mysql

## 0.9.0

### Minor Changes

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

- 87e4080: 2.0 removes these names. Each one has this replacement:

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

### Patch Changes

- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0
  - @stratum-hq/sdk@2.0.0

## 0.9.0-rc.1

### Minor Changes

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

- 87e4080: 2.0 removes these names. Each one has this replacement:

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

### Patch Changes

- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0-rc.1
  - @stratum-hq/sdk@2.0.0-rc.1

## 0.8.0

### Minor Changes

- 9800081: Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.

### Patch Changes

- Updated dependencies [9800081]
- Updated dependencies [02912fb]
- Updated dependencies [9800081]
- Updated dependencies [02912fb]
- Updated dependencies [02912fb]
  - @stratum-hq/core@1.9.0
  - @stratum-hq/sdk@1.5.0

## 0.7.2

### Patch Changes

- `idleTimeoutMs` of `MysqlPoolManager` and `MysqlDatabaseAdapter` accepts `0` or `Infinity` to keep idle pools open, and any longer time than a timer can wait. A negative value or `NaN` throws a `RangeError`. Earlier releases checked the pools every millisecond for these values.
- The shared adapter's scoped methods refuse an object or array as a column value or condition, because mysql2 expands those into SQL. Serialize JSON values with `JSON.stringify`. Dates, binary data and `raw()` values still work.
- `purgeTenantData` of the shared adapters skips views, and an error names the table or collection that failed, also in `MongoCollectionAdapter`. Earlier releases tried to delete from views, so a purge in a database with a view reported `success: false` although the tenant's data was gone.
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
  - @stratum-hq/core@1.8.1

## 0.7.1

### Patch Changes

- `withMysqlTenantScope` keeps the tenant condition in force when a `where` or `on` option is a `literal()` that contains `OR`.

## 0.7.0

### Minor Changes

- 99437c5: `withTenantScope` (Knex) accepts only plain ASCII column names (letters, digits, `_`, `$`, dotted qualifiers) in `insert()`, `update()`, `increment()` and `decrement()`; use plain Knex with an explicit `tenant_id` condition for other names. See GHSA-mg93-96h7-h9fq.
- 99437c5: `withTenantScope` (Knex) treats any key that resolves to `tenant_id` as the tenant column: any letter case, and table- or schema-qualified forms such as `notes.tenant_id` or `db.notes.TENANT_ID`. `update()` drops such keys from the data, `update(column, value)`, `increment()` and `decrement()` refuse them, and `insert()` drops them before it adds the current tenant's `tenant_id`. Previously a qualified key was passed through to MySQL. See GHSA-mg93-96h7-h9fq.

### Patch Changes

- 99437c5: README corrections (#476). lib: the usage metering link works on npm. control-plane: how to start it from an npm install, the health check at `/api/v1/health`, the OpenAPI URLs, and how to create the first admin key. db-adapters: the Sequelize wrapper scopes `query()` only. hono: the quick start defines `sdkClient`. mysql: the TypeORM subscriber reads the tenant from the `@stratum-hq/sdk` context, set with `runWithTenantContext` outside the SDK middleware. compliance: links to its new documentation page.
- e1b2249: The documented examples now compile under `tsc --strict` against the mysql2, Knex and Sequelize types:

  - A mysql2 `Pool` is assignable to `MysqlPoolLike`. `MysqlConnectionLike.execute()` takes `MysqlExecuteValue[]`, which mysql2 accepts, and `MysqlPoolLike.query()` resolves to a `[rows, fields]` tuple, so `const [rows] = await tenantPool.query(...)` compiles.
  - `withTenantScope(knex, tenantId)` returns the builder type of the Knex instance given. For a real Knex instance, that is Knex's `QueryBuilder`, so `orWhere()` and the three-argument `where()` compile. The runtime behavior does not change: the methods that the scope refuses still throw.
  - The `transaction` argument of the `withMysqlTenantScope()` callback has the Sequelize `Transaction` type, so `{ transaction }` can go into Sequelize query options.

- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
  - @stratum-hq/core@1.6.0
  - @stratum-hq/sdk@1.4.0

## 0.6.1

### Patch Changes

- b737034: Improve the npm metadata so that npm search finds the packages. Each `description` now starts with the problem the package solves. Each package carries the same multi-tenancy keywords, including `multitenancy`. The `homepage` field now points at the package's page on https://docs.stratum-hq.org instead of a GitHub folder. The first lines of each README link the documentation. No code changes.
- a1bd9aa: Replace em dashes in user-visible text with ordinary punctuation. This touches READMEs, package descriptions, CLI output, control plane startup log messages, the text that `@stratum-hq/create` writes into generated projects, and the assertion messages in `@stratum-hq/test-utils`. The CLI `health` and `migrate` tables now print `no` instead of a dash for an unset flag. No behavior changes.
- Updated dependencies [b737034]
- Updated dependencies [a1bd9aa]
  - @stratum-hq/core@1.5.1
  - @stratum-hq/sdk@1.3.1

## 0.6.0

### Minor Changes

- 2930b1a: withMysqlTenantScope scopes Sequelize models to the tenant (GHSA-v3rm-2g9r-cgfg). In 0.5.0 it only set the @stratum_tenant_id session variable, which nothing filters on. Behavior changes inside the callback, for models with a tenant_id attribute:

  - finds, counts and aggregates return only the tenant's rows, and every include of a tenant model is filtered in its join condition, including includes added by default or named scopes, by an included model's default scope, by `include: { all: true }` and by hooks; a scope's own where clause is kept;
  - bulk update, destroy, restore, increment and decrement change only the tenant's rows; `update()`, `destroy()` and `increment()` without a where clause are refused by Sequelize, as outside the helper;
  - updates never write tenant_id, whether it is given by attribute name or column name, in any letter case, and it is removed from a `fields` list; increment and decrement of tenant_id are refused;
  - creates and `bulkCreate()` write the tenant's tenant_id, also when a `fields` list leaves it out;
  - save, destroy and restore of an instance whose row belongs to another tenant, or of an existing instance of a model without a primary key, throw;
  - upsert, bulkCreate with updateOnDuplicate, truncate, and `or: true` or `right: true` on an include of a tenant model are refused;
  - a query that carries a tenant model but bypasses these methods throws, including inside model hooks, and a query whose tenant condition a hook removed (by replacing the where clause or adding includes late) is refused.

  The helper throws when it is not given a Sequelize v6 instance.

- 2930b1a: Enforce TypeORM tenant rules in the query builders (GHSA-v3rm-2g9r-cgfg). Behavior changes on a registered data source: inserts get the current tenant and updates drop tenant_id even with listeners off (`save(…, { listeners: false })`, `.callListeners(false)`); the tenant is written to whichever entity property maps to the tenant_id column, and a relation whose join column is tenant_id cannot set or change it (on insert it is removed, on update it is dropped); an insert whose primary key belongs to another tenant's row throws "insert refused" with or without listeners; INSERT … SELECT (`valuesFromSelect()`) into a tenant entity is refused, and into other tables a tenant-scoped SELECT keeps its tenant parameter; view entities built from a query builder are created by `synchronize()` without the tenant condition, while reads from a view with a tenant_id column stay scoped.
- 2930b1a: Scope TypeORM reads to the current tenant (GHSA-v3rm-2g9r-cgfg). Behavior changes: on a data source registered with registerStratumSubscriber, reads of entities with a tenant_id column (repository find, findOne, count, exists and aggregates, query builder getMany, getOne, getRawMany, getRawOne, getCount, getManyAndCount, getExists and stream, relation loading, and the row save() loads) now return only the current tenant's rows, joined tenant entities are filtered in the join condition, and such reads are refused outside a tenant context. Background jobs, scripts and workers that read tenant entities through a registered data source must now run inside a tenant context (runWithTenantContext), one tenant at a time. save() with the key of another tenant's row still throws, and an insert() whose primary key belongs to another tenant's row now throws the same Stratum error instead of a duplicate key error. Registration throws if the TypeORM select query builder cannot be scoped.

## 0.5.0

### Minor Changes

- 4c1686a: Tighten tenant scoping (GHSA-fxg8-jqvx-hpc5). Behavior changes: withTenantScope now throws on joins, union()/unionAll() and modify(); the TypeORM subscriber refuses upserts on tables whose unique keys lack tenant_id; MysqlTableAdapter.scopedTable throws without baseTables.
- 4c1686a: Scope TypeORM writes to the current tenant (GHSA-fxg8-jqvx-hpc5). Behavior changes: registerStratumSubscriber adds the tenant condition to update, delete and soft-delete query builders and refuses them outside a tenant context; save() of a row that belongs to another tenant throws; TRUNCATE (clear(), clearTable()) of a tenant table is refused; a subscriber added to dataSource.subscribers by hand now refuses every UPDATE and DELETE.

### Patch Changes

- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
  - @stratum-hq/sdk@1.3.0
  - @stratum-hq/core@1.5.0

## 0.4.0

### Minor Changes

- f5936fb: Add `registerStratumSubscriber(dataSource)`. It adds one `StratumTypeOrmSubscriber` to an initialized TypeORM data source, and a second call adds nothing. The subscriber now also rejects a TypeORM upsert whose conflict update writes `tenant_id`, so an upsert cannot give an existing row a different tenant.

### Patch Changes

- b47f84f: Declare sibling `@stratum-hq/*` dependencies with caret ranges instead of `"*"` or `>=`. An install now gets a sibling version that has the API the package calls, and never a future major version.
- e7e7b74: `MysqlPoolManager` no longer creates a duplicate pool when two first requests for one tenant arrive while the manager is at `maxPools`.

  - Concurrent first requests for one tenant now share one pool. Before, each request could create its own pool, and the manager lost track of the extra pool, which stayed open.
  - Each `getPool` call now counts as one hold, also when it waits for a pool that another request is creating. Eviction skips a held pool.
  - A release for a pool that `closePool` or `closeAll` removed no longer releases the new pool for the same tenant.
  - If ending an evicted pool fails, the request that caused the eviction no longer fails. The manager ignores that error.
  - `releasePool` now records the time of the release. The idle timeout counts from the end of the last use, as in the MongoDB and PostgreSQL pool managers. Before, a pool held for longer than `idleTimeoutMs` could close soon after its release.
  - If one pool fails to end during the idle cleanup, the manager still closes the other idle pools, and the error does not become an unhandled promise rejection.
  - `typeorm` (`^1.0.0`) and `sequelize` (`^6.0.0`) are now declared as optional peer dependencies. Before, `peerDependenciesMeta` named them, but `peerDependencies` did not.

- Updated dependencies [7e9ebcf]
- Updated dependencies [329cb16]
- Updated dependencies [b47f84f]
- Updated dependencies [e7e7b74]
- Updated dependencies [329cb16]
- Updated dependencies [cd7b950]
- Updated dependencies [e7e7b74]
- Updated dependencies [ac561f9]
- Updated dependencies [ac561f9]
- Updated dependencies [ac561f9]
- Updated dependencies [329cb16]
- Updated dependencies [694a3d3]
- Updated dependencies [694a3d3]
  - @stratum-hq/core@1.4.0
  - @stratum-hq/sdk@1.2.0

## 0.3.0

### Minor Changes

- dca0826: Harden the TypeORM subscriber tenant handling (GHSA-62pj-p2pf-4mvh).

### Patch Changes

- dca0826: Harden tenant filtering and per-tenant purge in the MySQL and MongoDB adapters (GHSA-62pj-p2pf-4mvh).
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
  - @stratum-hq/sdk@1.1.0
  - @stratum-hq/core@1.3.0

## 0.2.1

### Patch Changes

- b55ae70: Correct and complete package metadata for the npm registry listing.

  Every published package now declares `license` (MIT), `author`, `homepage`, and
  `bugs`. Runtime packages declare `engines` (Node >=20) to match the project's
  support policy; this fixes `@stratum-hq/cli`, which previously declared Node >=18.
  `@stratum-hq/mysql` and `@stratum-hq/mongodb` gain the `keywords` array they were
  missing. No runtime code changes.

- Updated dependencies [b55ae70]
- Updated dependencies [c17b1a5]
- Updated dependencies [c17b1a5]
- Updated dependencies [5e87692]
- Updated dependencies [4adcbb5]
- Updated dependencies [c17b1a5]
- Updated dependencies [c17b1a5]
  - @stratum-hq/core@1.0.0
  - @stratum-hq/sdk@1.0.0

## 0.2.0

### Minor Changes

- Security hardening release plus ecosystem polish: NestJS ALS context-leak fix, SSRF-safe webhook validation, production JWT/HKDF enforcement, fail-closed ORM adapters, SHA-pinned CI (#84); `create --preset` architecture with ORM-aware generators and Stack Wizard (#85); scaffolded projects now target Next 15 / React 19 / NestJS 11; MIT LICENSE and READMEs shipped in every package; dependency security bumps across the workspace.

### Patch Changes

- Updated dependencies
  - @stratum-hq/core@0.3.0
  - @stratum-hq/sdk@0.3.0

## 0.1.1

### Patch Changes

- Security hardening: fix NestJS tenant context leak, SSRF bypass in webhook delivery, RLS session scoping, fail-closed DB adapters, JWT secret hardening, tenant endpoint scoping, Knex INSERT injection, GitHub Actions pinning
