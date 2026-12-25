# @stratum-hq/mongodb

## 0.8.0

### Minor Changes

- e7a6d3a: `@stratum-hq/mongodb` accepts only `mongodb` `^7.0.0` and `mongoose` `^9.0.0`. Upgrade the MongoDB driver 6 to 7 and Mongoose 8 to 9 together with this release. With the driver 7 and Mongoose 9, the package behaves as before.

  `@stratum-hq/create` generates MongoDB projects with the `mongo:8` image. An existing project keeps its `docker-compose.yml`.

  The `docker-compose.yml` of this repository also uses `mongo:8`. A `mongodata` volume that `mongo:7` made does not open: the server exits with `UPGRADE PROBLEM: Found an invalid featureCompatibilityVersion document`. If you do not need the test data, remove the volume. If you need it, do these steps:

  1. Set the image to `mongo:8.0` and start the server.
  2. Run `docker compose --profile test exec mongodb mongosh --eval 'db.adminCommand({ setFeatureCompatibilityVersion: "8.0", confirm: true })'`.
  3. Stop the server, set the image back to `mongo:8` and start it.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

### Patch Changes

- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0
  - @stratum-hq/sdk@2.0.0

## 0.8.0-rc.1

### Minor Changes

- e7a6d3a: `@stratum-hq/mongodb` accepts only `mongodb` `^7.0.0` and `mongoose` `^9.0.0`. Upgrade the MongoDB driver 6 to 7 and Mongoose 8 to 9 together with this release. With the driver 7 and Mongoose 9, the package behaves as before.

  `@stratum-hq/create` generates MongoDB projects with the `mongo:8` image. An existing project keeps its `docker-compose.yml`.

  The `docker-compose.yml` of this repository also uses `mongo:8`. A `mongodata` volume that `mongo:7` made does not open: the server exits with `UPGRADE PROBLEM: Found an invalid featureCompatibilityVersion document`. If you do not need the test data, remove the volume. If you need it, do these steps:

  1. Set the image to `mongo:8.0` and start the server.
  2. Run `docker compose --profile test exec mongodb mongosh --eval 'db.adminCommand({ setFeatureCompatibilityVersion: "8.0", confirm: true })'`.
  3. Stop the server, set the image back to `mongo:8` and start it.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

### Patch Changes

- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
  - @stratum-hq/core@2.0.0-rc.1
  - @stratum-hq/sdk@2.0.0-rc.1

## 0.7.1

### Patch Changes

- `MongoPoolManager` and `MongoDatabaseAdapter` accept a `baseUri` with several hosts, with or without a trailing slash, and refuse one that is not a MongoDB URI. Earlier releases lost the hosts of a URI without a trailing slash.
- Every method of the scoped collection passes its options to the driver, and `CollectionLike` declares them. Earlier releases ignored the options of `findOne`, `insertOne`, `insertMany`, `deleteOne`, `deleteMany`, `aggregate`, `countDocuments`, `distinct` and `bulkWrite`, so a write with `{ session }` ran outside the transaction and a projection had no effect.
- A `collation` on a query, cursor or bulk operation, or on a Mongoose schema, can no longer match documents of a tenant whose ID differs only by case, accents or punctuation.
- `purgeTenantData` of the shared adapters skips views, and an error names the table or collection that failed, also in `MongoCollectionAdapter`. Earlier releases tried to delete from views, so a purge in a database with a view reported `success: false` although the tenant's data was gone.
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
  - @stratum-hq/core@1.8.1

## 0.7.0

### Minor Changes

- e1b2249: A `MongoClient` of the mongodb driver is assignable to `MongoClientLike`, so the adapters accept it without `as unknown as MongoClientLike`. `CollectionLike.bulkWrite()` takes a readonly array, `CollectionLike.createIndex()` takes a `Record<string, MongoIndexDirection>`, and `DatabaseLike.dropDatabase()` resolves to `unknown`.
- e1b2249: Fix `stratumPlugin` document writes and support Mongoose 9.

  - `Model.create()` and `new Model().save()` in a tenant context now work. The plugin sets `tenant_id` in a `pre('validate')` hook, because Mongoose validates the required field before the `pre('save')` hooks run.
  - The plugin hooks now work on Mongoose 9, which calls pre hooks without a `next` callback. Before, `insertMany()`, `save()` and `bulkWrite()` threw on Mongoose 9.
  - `package.json` now declares the supported Mongoose versions as an optional peer dependency: `"mongoose": "^8.0.0 || ^9.0.0"`. npm warns when an application installs a different major version.

  This is a minor release because the new peer range adds Mongoose 9 support.

- 99437c5: `stratumPlugin`: `save()` of an existing document now includes the current tenant in its update filter. A save that does not match a document of the current tenant fails with a `DocumentNotFoundError` and changes nothing. (GHSA-mg93-96h7-h9fq)

### Patch Changes

- 99437c5: The shared-collection proxy of `MongoSharedAdapter` now throws when a filter names a tenant other than the current one, instead of quietly returning the current tenant's documents for `find({ tenant_id: other })` and nothing for `find({ $and: [{ tenant_id: other }] })`. Any condition on `tenant_id` other than the current tenant's ID (as a value or `{ $eq: id }`) is refused, at the top level or inside `$and`, `$or` or `$nor`, for every filter method, `bulkWrite` filters and a find cursor's `filter()`. (#477)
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

- 508c6b8: The scoped `watch()` of `stratumPlugin` can now deliver delete events. Pass `{ watchDeletes: true }` to the plugin. The stream then reads the tenant of a delete event from its change stream pre-image, and delivers the event only to the tenant that owned the document. The option needs MongoDB 6.0 or later and `changeStreamPreAndPostImages` enabled on the collection. If the collection has no pre-images, the stream emits a clear error and closes. Without the option, the behavior does not change.

## 0.5.0

### Minor Changes

- 4c1686a: Tighten tenant scoping (GHSA-fxg8-jqvx-hpc5). Behavior changes: stratumPlugin replaces Model.watch() with a tenant-filtered change stream that drops delete, drop, rename and invalidate events and throws without a tenant context, and refuses a schema that already defines watch(); aggregate cursors run the pipeline as checked; MongoCollectionAdapter.scopedCollection throws without baseCollections.

### Patch Changes

- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
  - @stratum-hq/sdk@1.3.0
  - @stratum-hq/core@1.5.0

## 0.4.0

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

- dca0826: Harden MongoDB tenant scoping in the shared-collection proxy and Mongoose plugin, and make `assertMongoIsolation` run through the adapter under test (GHSA-699c-qcjr-hw36).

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
