# @stratum-hq/control-plane

## 2.0.0

### Major Changes

- f3832c1: The control plane does not start without `DATABASE_ADMIN_URL`. An error message of `assertConfigInheritance` shows both pools.
- f3832c1: `allowLegacyKeyHashes` defaults to `false`. While
  `STRATUM_API_KEY_HMAC_SECRET` is set, an API key with a legacy SHA-256 hash
  does not authenticate, and the control plane answers 401. A process logs one
  warning with the option name. To accept such a key, set the option to `true`,
  or `STRATUM_ALLOW_LEGACY_KEY_HASHES=true` for the control plane. The
  `STRATUM_LEGACY_KEY_HASHES_DEFAULT` process warning is removed.

  The server and the migration command of the control plane exit with code 1 and
  name `DATABASE_ADMIN_URL` when it is missing or empty. `npm run migrate` now
  runs the migrations: before, it did nothing.
  `GET /api/v1/health` always returns `admin_db`.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- f3832c1: `purgeTenant` throws `TenantNotFoundError` when no tenant has the ID, and
  changes nothing. The control plane answers such a purge with 404. Before, both
  reported success.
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

- 8c950c1: The control plane uses `@stratum-hq/lib` 2.0. At its start it migrates the
  database to the 2.0 schema.

  - It needs PostgreSQL 16 or later, and a database with each 1.11 migration that
    is ready for 2.0. Without that, it does not start and changes nothing.
  - The login that migrates must be able to act as the control role. Set
    `DATABASE_ADMIN_URL` to the admin login.
  - Tenants in responses no longer contain `ancestry_ltree`.

- f3832c1: `stratum doctor`, `stratum health`, `initialize()` with `enforceRls: true` and
  the control plane use one definition of a safe application login.

  - A safe application login:
    - is not a superuser, has no `BYPASSRLS` and no `REPLICATION`, and cannot use
      a role that has one of them with `SET ROLE`;
    - does not have the rights of `pg_read_server_files`,
      `pg_write_server_files` or `pg_execute_server_program`;
    - is not a member of the control role, and is not the admin login;
    - owns no Stratum object and not the Stratum schema, and cannot create
      objects in that schema;
    - writes no Stratum table or column, reads no credential table or column,
      and has no `TRIGGER` privilege on a Stratum table.
  - The definition applies with and without the control role on the tables.
  - When a `role` setting makes a connection run as another role than its login,
    `stratum doctor` and `stratum health` check both.
  - Outside development and test, the control plane does not start with an unsafe
    application login. Before you upgrade the control plane, run
    `stratum db roles --apply` to set the grants of the application login, then
    run `stratum doctor` and correct each failure that it reports.
  - `stratum doctor` and `stratum health` exit with code 1 for such a login.
    `health` also exits with code 1 for the other isolation faults that `doctor`
    fails.
  - `doctor` and `health` warn about views and `SECURITY DEFINER` functions that
    run with the rights of a superuser, a `BYPASSRLS` role or a member of the
    control role, and that the application login can use.
  - `doctor`, `health` and `scan` check the tables in the schemas on the search
    path of the application login, and print these schemas.
  - `doctor` runs the integrity check of the Stratum schema, warns about a control
    role with `SUPERUSER` or `BYPASSRLS`, and prints the number of active API keys
    with a legacy hash.
  - `health` and `scan` name the upgrade guide on a 1.x database.
  - `@stratum-hq/lib` exports `schemaIntegrityProblems()`, and the report of
    `inspectRoleModel()` has `controlRoleIssues`.

### Patch Changes

- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [f3832c1]
- Updated dependencies [87e4080]
- Updated dependencies [8c950c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
  - @stratum-hq/lib@2.0.0
  - @stratum-hq/core@2.0.0

## 2.0.0-rc.1

### Major Changes

- f3832c1: The control plane does not start without `DATABASE_ADMIN_URL`. An error message of `assertConfigInheritance` shows both pools.
- f3832c1: `allowLegacyKeyHashes` defaults to `false`. While
  `STRATUM_API_KEY_HMAC_SECRET` is set, an API key with a legacy SHA-256 hash
  does not authenticate, and the control plane answers 401. A process logs one
  warning with the option name. To accept such a key, set the option to `true`,
  or `STRATUM_ALLOW_LEGACY_KEY_HASHES=true` for the control plane. The
  `STRATUM_LEGACY_KEY_HASHES_DEFAULT` process warning is removed.

  The server and the migration command of the control plane exit with code 1 and
  name `DATABASE_ADMIN_URL` when it is missing or empty. `npm run migrate` now
  runs the migrations: before, it did nothing.
  `GET /api/v1/health` always returns `admin_db`.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- f3832c1: `purgeTenant` throws `TenantNotFoundError` when no tenant has the ID, and
  changes nothing. The control plane answers such a purge with 404. Before, both
  reported success.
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

- 8c950c1: The control plane uses `@stratum-hq/lib` 2.0. At its start it migrates the
  database to the 2.0 schema.

  - It needs PostgreSQL 16 or later, and a database with each 1.11 migration that
    is ready for 2.0. Without that, it does not start and changes nothing.
  - The login that migrates must be able to act as the control role. Set
    `DATABASE_ADMIN_URL` to the admin login.
  - Tenants in responses no longer contain `ancestry_ltree`.

- f3832c1: `stratum doctor`, `stratum health`, `initialize()` with `enforceRls: true` and
  the control plane use one definition of a safe application login.

  - A safe application login:
    - is not a superuser, has no `BYPASSRLS` and no `REPLICATION`, and cannot use
      a role that has one of them with `SET ROLE`;
    - does not have the rights of `pg_read_server_files`,
      `pg_write_server_files` or `pg_execute_server_program`;
    - is not a member of the control role, and is not the admin login;
    - owns no Stratum object and not the Stratum schema, and cannot create
      objects in that schema;
    - writes no Stratum table or column, reads no credential table or column,
      and has no `TRIGGER` privilege on a Stratum table.
  - The definition applies with and without the control role on the tables.
  - When a `role` setting makes a connection run as another role than its login,
    `stratum doctor` and `stratum health` check both.
  - Outside development and test, the control plane does not start with an unsafe
    application login. Before you upgrade the control plane, run
    `stratum db roles --apply` to set the grants of the application login, then
    run `stratum doctor` and correct each failure that it reports.
  - `stratum doctor` and `stratum health` exit with code 1 for such a login.
    `health` also exits with code 1 for the other isolation faults that `doctor`
    fails.
  - `doctor` and `health` warn about views and `SECURITY DEFINER` functions that
    run with the rights of a superuser, a `BYPASSRLS` role or a member of the
    control role, and that the application login can use.
  - `doctor`, `health` and `scan` check the tables in the schemas on the search
    path of the application login, and print these schemas.
  - `doctor` runs the integrity check of the Stratum schema, warns about a control
    role with `SUPERUSER` or `BYPASSRLS`, and prints the number of active API keys
    with a legacy hash.
  - `health` and `scan` name the upgrade guide on a 1.x database.
  - `@stratum-hq/lib` exports `schemaIntegrityProblems()`, and the report of
    `inspectRoleModel()` has `controlRoleIssues`.

### Patch Changes

- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [f3832c1]
- Updated dependencies [87e4080]
- Updated dependencies [8c950c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
  - @stratum-hq/lib@2.0.0-rc.1
  - @stratum-hq/core@2.0.0-rc.1

## 1.7.0

### Minor Changes

- 9800081: Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.
- 02912fb: Add the HTTP routes for custom domains (`/api/v1/tenants/:id/domains`) and for the tenant of a request host (`GET /api/v1/tenants/by-host`), and the `StratumClient` methods `listTenantDomains`, `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `resolveTenantByHost`. Only a global API key with the `admin` scope can verify a domain. A host selects a tenant and does not authenticate a user.

  The control plane now accepts a path parameter of up to 254 characters, because a domain name can have 253. The limit was 100.

### Patch Changes

- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [02912fb]
- Updated dependencies [02912fb]
- Updated dependencies [02912fb]
  - @stratum-hq/core@1.9.0
  - @stratum-hq/lib@1.11.0

## 1.6.3

### Patch Changes

- A tenant-scoped admin key can rotate, revoke and list (`?tenant_id=`) the API keys of the tenants below its own. A `tenant_id` outside its scope gets 403 instead of the caller's own keys. Requests to unknown paths count against the rate limit.
- bca4b0c: `createPermission` throws `PermissionAlreadyExistsError` for a key that the tenant already has a policy for, and `createRegion` throws `RegionAlreadyExistsError` for a slug that is taken. The control plane answers 409. Earlier releases passed on the raw database error, and the control plane answered 500.
- Tenant data exports are recorded in the audit log as `tenant.exported`. `exportTenantData` takes an optional audit context, and the export route passes it.
- bca4b0c: A key with a `rate_limit_max` above `RATE_LIMIT_MAX` gets that limit from a single IP address. Earlier releases stopped it at `RATE_LIMIT_MAX`. The new `TRUST_PROXY` setting, off by default, makes the IP limit and the audit log use the client address behind a reverse proxy.
- bca4b0c: `setConfig` throws a `ValidationError` when the input has no `value`, and `PUT /api/v1/tenants/:id/config/:key` answers 400. Earlier releases answered 500.
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
  - @stratum-hq/lib@1.10.2
  - @stratum-hq/core@1.8.1

## 1.6.2

### Patch Changes

- 5adbdfa: The `fastify` range starts at 5.12.10, past the December 2026 advisories, which include an authentication bypass.
- 5adbdfa: The server delivers due webhook deliveries when it starts and every 30 seconds, so a restart no longer strands a retry.
- Updated dependencies [5adbdfa]
- Updated dependencies [5adbdfa]
  - @stratum-hq/lib@1.10.1

## 1.6.1

### Patch Changes

- 796326d: The `fastify` range starts at 5.12.6, past an advisory published for earlier 5.12 releases.

## 1.6.0

### Minor Changes

- ab8752d: Move to zod 4 (`^4.6.6`). zod 3 has no fixed release for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), so `npm audit` reported it for every install of `@stratum-hq/core`.

  What changes for callers:

  - The schemas that `@stratum-hq/core` exports are zod 4 schemas. Code that extends or composes them, or infers types from them, needs zod 4 as well.
  - Array inputs have upper limits: at most 100 conditions on an ABAC policy, at most one entry per event type in a webhook's `events`, and at most 3 entries in a role's `scopes`.
  - Datetime inputs must include seconds, and a time zone offset must be written as `+HH:MM`. `Date.prototype.toISOString()` output is unaffected.
  - The `code` and `message` of each validation issue, in `VALIDATION_ERROR` responses and in `ValidationError` details, are now the values zod 4 reports. For example, a malformed string has `code: "invalid_format"` where it had `invalid_string`. The `path` of each issue is unchanged.
  - UUID fields accept the same values as before: any 8-4-4-4-12 hex string, as the PostgreSQL `uuid` type does.

  `@stratum-hq/control-plane` no longer depends on `zod-to-json-schema`, which it did not use.

### Patch Changes

- Updated dependencies [ab8752d]
  - @stratum-hq/core@1.8.0

## 1.5.1

### Patch Changes

- ad4e3a3: Config overrides keep the sensitive flag of the key. An override of a config key that an ancestor marked sensitive is stored as sensitive, even when the write passes `sensitive: false`. When a tenant stores a key as sensitive, the overrides of that key in its descendants are stored as sensitive in the same transaction. A config write that leaves out `sensitive` keeps the key's current flag; an explicit `sensitive: false` still clears a flag the tenant set itself. A `batchSetConfig` call that names the same key more than once is rolled back. `SetConfigInputSchema` no longer defaults `sensitive` to `false`, so an omitted flag reaches the library as omitted, including through the control plane config routes. `ConfigEditor` sends the flag when it overrides an inherited sensitive key.

  After upgrading, run `stratum.applySensitiveConfigFlags()` once to apply the flag to existing overrides.

- Updated dependencies [ad4e3a3]
  - @stratum-hq/core@1.7.0
  - @stratum-hq/lib@1.10.0

## 1.5.0

### Minor Changes

- 99437c5: `GET /api/v1/tenants/:id/context` now requires the `read` scope instead of `admin`. The SDK middleware, the NestJS guard and the Hono resolver call this route, so an app server needs only a `read` key: a tenant-scoped key resolves its own tenant and its descendants, and a global key resolves any tenant. Admin keys keep working. A scope refusal now names the scope the route requires. The SDK documentation states the scope its middleware needs. (GHSA-mg93-96h7-h9fq)
- 99437c5: Optional admin login for the opt-in role model of `@stratum-hq/lib` migration 032 (GHSA-mg93-96h7-h9fq).

  - `DATABASE_ADMIN_URL`: when set, the migrations, the library (as `adminPool`) and tenant schema and database provisioning run on the admin login, both logins are checked against the role model at startup, and `/api/v1/health` reports `admin_db`. When unset, the control plane behaves as before.
  - `STRATUM_CONTROL_ROLE` names the control role, and `STRATUM_ALLOW_LEGACY_KEY_HASHES` (`true` or `false`) sets the library's `allowLegacyKeyHashes`.

- 99437c5: Make the control plane's error responses match its docs. (#472)

  - **Breaking for clients of `PUT /api/v1/tenants/:id/config/batch`:** a batch that is rolled back is no longer answered with `200 OK`. A key locked by an ancestor gets `403 CONFIG_LOCKED`, the status of a single locked write, and an invalid entry gets `400 VALIDATION_ERROR`. Nothing is written in either case, and `error.details` holds the per-key result (`results`, `succeeded`, `failed`, `rolled_back: true`). A batch that is written in full still gets `200 OK` with the same result.
  - A path id that is not a UUID, on any route, gets `400 VALIDATION_ERROR` instead of `500`. A caller without credentials still gets `401` first.
  - A path that matches no route gets the documented `{ "error": { "code": "NOT_FOUND", ... } }` body. It is still `401` before authentication.
  - A 5xx response is logged through the Fastify logger, with the request id, in every environment, not only when `NODE_ENV` is `development`. The client still gets no detail of the cause.
  - Startup prints "Running migrations..." once.
  - The docs now give `CONFIG_LOCKED` its real status, 403, which is unchanged.

- 99437c5: Sensitive config values are still inherited, but reads of a descendant's config now return them masked: `value: null`, `sensitive: true` and `masked: true`, with `source_tenant_id` naming the tenant that set the value. A tenant's own sensitive values are unchanged.

  - `@stratum-hq/lib`: `resolveConfig`, `getConfigWithInheritance`, `getTenantContext` and `diffConfig` take an optional `ResolveConfigOptions`. Pass `{ revealSensitive: true }` in trusted server code that needs an inherited secret, or `{ viewerTenantId }` to reveal only the values that tenant set.
  - `@stratum-hq/control-plane`: the config, inheritance, diff and context routes reveal an inherited sensitive value only to a key of the tenant that set it. Global keys get the masked entry and can read the value from the owning tenant's own config.
  - `@stratum-hq/react`: `ConfigEditor` and `ConfigInheritanceVisualizer` show a masked value as "Sensitive value set by an ancestor" and never pre-fill it into the edit field.
  - `@stratum-hq/core`: `ResolvedConfigEntry` and `ConfigDiffEntry` gain optional `sensitive` and `masked` fields, and `ResolveConfigOptions` is exported.

  (GHSA-mg93-96h7-h9fq)

### Patch Changes

- 99437c5: With `DATABASE_ADMIN_URL`, migrations run with the control-role opt-in, so migration 032 may grant the control role to the admin login (GHSA-mg93-96h7-h9fq).
- 99437c5: A query-string tenant id (`tenant_id`, `tenant_a`, `tenant_b`) that is not a UUID now gets 400 `VALIDATION_ERROR` instead of a 500, after authentication and before any lookup. The error lists one issue per bad parameter, with the path `["query", "<name>"]`. This covers `GET /api/v1/webhooks`, `GET /api/v1/api-keys`, `GET /api/v1/roles`, `GET /api/v1/audit-logs` and `GET /api/v1/config/diff`. (GHSA-mg93-96h7-h9fq)
- 99437c5: The control plane checks the role model at startup also without `DATABASE_ADMIN_URL`, and its migrations refuse a `DATABASE_ADMIN_URL` that logs in as the same role as `DATABASE_URL` (GHSA-mg93-96h7-h9fq).
- 99437c5: README corrections (#476). lib: the usage metering link works on npm. control-plane: how to start it from an npm install, the health check at `/api/v1/health`, the OpenAPI URLs, and how to create the first admin key. db-adapters: the Sequelize wrapper scopes `query()` only. hono: the quick start defines `sdkClient`. mysql: the TypeORM subscriber reads the tenant from the `@stratum-hq/sdk` context, set with `runWithTenantContext` outside the SDK middleware. compliance: links to its new documentation page.
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [e1b2249]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
  - @stratum-hq/lib@1.8.0
  - @stratum-hq/core@1.6.0

## 1.4.1

### Patch Changes

- b737034: Improve the npm metadata so that npm search finds the packages. Each `description` now starts with the problem the package solves. Each package carries the same multi-tenancy keywords, including `multitenancy`. The `homepage` field now points at the package's page on https://docs.stratum-hq.org instead of a GitHub folder. The first lines of each README link the documentation. No code changes.
- a1bd9aa: Replace em dashes in user-visible text with ordinary punctuation. This touches READMEs, package descriptions, CLI output, control plane startup log messages, the text that `@stratum-hq/create` writes into generated projects, and the assertion messages in `@stratum-hq/test-utils`. The CLI `health` and `migrate` tables now print `no` instead of a dash for an unset flag. No behavior changes.
- Updated dependencies [b737034]
- Updated dependencies [a1bd9aa]
- Updated dependencies [0c2ef75]
  - @stratum-hq/lib@1.7.0
  - @stratum-hq/core@1.5.1

## 1.4.0

### Minor Changes

- 508c6b8: The control plane route `POST /api/v1/maintenance/rotate-encryption-key` accepts optional `old_salt` and `new_salt` in hex, and passes them to `rotateEncryptionKey`. A control plane operator can now move encrypted data to a new HKDF salt. The route accepts the same key as `old_key` and `new_key` when the two salts differ. It answers `400 VALIDATION_ERROR` when a salt is not a non-empty, even-length hex string.

  `rotateEncryptionKey` in `@stratum-hq/lib` now throws a `ValidationError` for an `oldSalt` or `newSalt` that is not a non-empty, even-length hex string, and changes no row. Before, the hex decoder shortened such a salt without an error, and an empty salt fell back to the configured salt.

### Patch Changes

- Updated dependencies [508c6b8]
- Updated dependencies [508c6b8]
  - @stratum-hq/lib@1.6.0

## 1.3.0

### Minor Changes

- 4c1686a: The control plane's JWT_SECRET presence, length and placeholder checks now apply in every environment other than `development` and `test`, not only `production` (GHSA-p3jw-vw8m-3rqr).
- 4c1686a: Every control-plane route now declares its required scope in route config, and a route without a declaration is refused (GHSA-p3jw-vw8m-3rqr).
- 4c1686a: Control-plane migrations enforce RLS, and the missing `JWT_AUDIENCE` warning fires, in every environment other than `development` and `test` (an unset `NODE_ENV` counts as `development`) (GHSA-jx2p-pffr-c5gh).
- 4c1686a: Global operator API keys now receive tenant-state errors (403 `TENANT_SUSPENDED`, 410 `TENANT_ARCHIVED`, 409 `TENANT_PENDING`) on config, permission, webhook and consent writes to a tenant that is not active, and usage events are refused for a tenant that is not active (GHSA-54ff-f8q6-8mfx).

### Patch Changes

- 4c1686a: Authenticated requests to a path that matches no route now get 404 instead of 403; unauthenticated requests still get 401, and matched routes stay default-deny (GHSA-p3jw-vw8m-3rqr).
- 96e9a3c: An error below 500 that has no Stratum code now gets a code from its status, not `VALIDATION_ERROR`. The codes are `BAD_REQUEST` (400 and any unlisted status), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `CONFLICT` (409), `PAYLOAD_TOO_LARGE` (413), `UNSUPPORTED_MEDIA_TYPE` (415), and `RATE_LIMITED` (429). A Fastify schema validation error keeps `VALIDATION_ERROR`. A client that read `VALIDATION_ERROR` for a request body that is not valid JSON must now read `BAD_REQUEST`.
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
  - @stratum-hq/lib@1.5.0
  - @stratum-hq/core@1.5.0

## 1.2.0

### Minor Changes

- 329cb16: Every 400 `VALIDATION_ERROR` about request fields now lists the failed fields in `error.details.issues`. Each item has `path`, `message` and `code`. Before, a zod failure used `error.issues`, a library `ValidationError` used `error.details.issues`, and the key and role routes used a top-level `details`. The old fields stay as deprecated copies for one release: `error.issues` on every such response, and the top-level `details` on the key and role routes. The deprecated copies now carry the same trimmed issues as `error.details.issues`, with only `path`, `message` and `code`. Before, they carried the raw zod issues, which have more fields that differ per issue code.

  The error handler now finds a `StratumError` by its shape, not by `instanceof`. An error from a second copy of `@stratum-hq/core` keeps its status code, code and details.

- 7e9ebcf: Input schemas are now stricter, and the control plane rejects some requests that it accepted before. This is a deliberate tightening. Some of the values that the schemas now reject were valid in PostgreSQL and succeeded before this release.

  The control plane returns `400 VALIDATION_ERROR` for these values:

  - `CreateAbacPolicyInputSchema.priority` must be in the `INTEGER` range, -2147483648 to 2147483647. Before this release, a value outside that range caused a `500`.
  - `GrantConsentInputSchema.expires_at` must be an ISO 8601 datetime with a time zone (`Z` or an offset such as `+02:00`). `POST /api/v1/tenants/:tenantId/consent` returned `201` for these forms before, and now returns `400`:
    - a date without a time, such as `2027-12-31`
    - a datetime without a time zone, such as `2027-12-31T00:00:00`
    - the PostgreSQL special values `infinity` and `epoch`

    Send a full datetime with a time zone, such as `2027-12-31T00:00:00Z`.

  - `RecordUsageInputSchema.quantity` must be at most `Number.MAX_SAFE_INTEGER` (2^53 - 1). Before this release, a quantity from 2^53 up to the `BIGINT` limit (about 9.2e18) succeeded, and a larger quantity caused a `500`.
  - The datetime fields of `GrantConsentInputSchema`, `RecordUsageInputSchema`, `UsageAggregateQuerySchema`, `AuditLogQuerySchema`, and `RecordAuditEventInputSchema` reject year 0000, which PostgreSQL has no value for.

### Patch Changes

- 7e9ebcf: Request spans now carry the `stratum.tenant_id` attribute for authenticated callers, with API keys and with JWTs. The hook read the tenant before authentication ran, so the attribute was never set. Spans also record the request path without its query string in the span name, `http.url`, and `http.route`. If a client disconnects before the response, the span now ends with an error status. Before this change, it stayed open.
- b47f84f: Declare sibling `@stratum-hq/*` dependencies with caret ranges instead of `"*"` or `>=`. An install now gets a sibling version that has the API the package calls, and never a future major version.
- e7e7b74: Report invalid input as a validation error, not as a server or database error.

  Breaking for some callers: `@stratum-hq/lib` now rejects input that it stored before, and `recordAuditEvent` throws a different error class.

  - `@stratum-hq/lib`: `grantConsent` validates its input with `GrantConsentInputSchema`. It now throws a `ValidationError` and writes no row for:
    - an empty `subject_id` or `purpose`.
    - an `expires_at` that is only a date (`2026-12-31`), or a date and time without a time zone offset (`2026-12-31T00:00:00`). Before, PostgreSQL stored these values, and it read a time without an offset in the time zone of the database session.
    - an `expires_at` that PostgreSQL cannot store, such as `infinity`. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/lib`: `createAbacPolicy` validates its input with `CreateAbacPolicyInputSchema`. It now throws a `ValidationError` and writes no row for:
    - an empty `name`, `resource_type` or `action`, or a condition with an empty `attribute` or an unknown `operator`. Before, the policy was stored.
    - a `priority` that is not an integer from -2147483648 to 2147483647. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/lib`: `recordAuditEvent` now throws a `ValidationError` for invalid input, with the zod issues in `details.issues`. Before, it threw a `ZodError`. A check such as `err instanceof ZodError` no longer matches. Check `err instanceof ValidationError` instead.
  - `@stratum-hq/lib`: `recordAuditEvent` now throws a `ValidationError` for a `sourceIp` that is not an IP address. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/core`: `RecordAuditEventInputSchema.sourceIp` now accepts only an IPv4 or IPv6 address, with an optional `/prefix` (`203.0.113.7`, `10.0.0.0/8`, `2001:db8::1/128`). This matches the `INET` column. The `source_ip` value that `queryAuditLogs` returns, such as `203.0.113.7/32`, is accepted. The schema rejects an IPv6 zone index (`fe80::1%eth0`) and an IPv4 address with leading zeros (`010.0.0.1`). Before, the schema accepted any string.
  - `@stratum-hq/control-plane`: the error handler identifies a `ZodError` by its shape, so a `ZodError` from another copy of zod now gets a `400 VALIDATION_ERROR` response instead of a `500`.

- 329cb16: Region conflicts now throw typed errors instead of a plain `Error`:

  - `deleteRegion` throws `RegionInUseError` (code `REGION_IN_USE`, status code 409) when active tenants are still assigned to the region.
  - `migrateRegion` throws `RegionNotActiveError` (code `REGION_NOT_ACTIVE`, status code 409) when the target region is not `active`.

  `@stratum-hq/lib` now exports `RegionInUseError` and `RegionNotActiveError`. The thrown class changes from `Error` to these `StratumError` subclasses, so a caller can check the class or the `code`. The error messages do not change.

  The control plane now answers `409` with these codes for `DELETE /api/v1/regions/:id` and `POST /api/v1/tenants/:id/migrate-region`. Before, it answered `500 INTERNAL_SERVER_ERROR`.

- cd7b950: A missing region now gives a typed not-found error. Core adds `RegionNotFoundError` with the code `REGION_NOT_FOUND`. Lib re-exports it, the lib region functions throw it, and `migrateRegion` throws `TenantNotFoundError` for a missing tenant. The control plane answers 404 instead of 500 for these requests.
- 7e9ebcf: `rotateEncryptionKey` can now resume after a partial failure.

  The rotation commits in batches. Before this change, a run that failed partway could not be repeated: the second run failed on the first value that was already on the new key. Now the run keeps a value that already decrypts with the new key. It also continues past a value that decrypts with neither key.

  `KeyRotationResult` has two new fields:

  - `already_rotated`: the number of values that already decrypt with the new key.
  - `unreadable`: the rows (`table` and `id`) whose value decrypts with neither key. The run leaves them unchanged.

  `config_entries_rotated` and `webhooks_rotated` now count only the values that this run re-encrypted. A value that was already on the new key counts in `already_rotated`, not in these two fields.

  A rotation with the wrong old key still fails, so the new tolerance for unreadable rows cannot hide a wrong key. If encrypted values exist and none of them decrypts with the old key or the new key, `rotateEncryptionKey` throws a `ValidationError` and changes no row. When some rows decrypt and some do not, the run completes and logs the warning `encryption key rotation left unreadable rows` with the count and the rows.

  The control plane `POST /api/v1/maintenance/rotate-encryption-key` response now has these fields: `config_entries_rotated`, `webhooks_rotated`, `already_rotated`, and `unreadable`. The OpenAPI spec documented a `re_encrypted_count` field, which the endpoint never returned; the spec now shows the real response. The endpoint returns `400 VALIDATION_ERROR` when encrypted values exist and none of them decrypts with either key.

- e7e7b74: Every `tenant_isolation` policy that Stratum generates now reads the tenant with `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`, the same form as the policies in Stratum's own migrations. This applies to `createPolicy` and `createIsolationPolicy` in `@stratum-hq/db-adapters`, to `stratum migrate` and the SQL from `stratum scan --generate`, and to `setupRLSForTable` in the control plane.

  On a pooled connection, the setting reads as `''` after the transaction that set it ends. Before, a query on that connection with no tenant context failed with `invalid input syntax for type uuid: ""`. Now the query returns no rows.

  Policies that already exist in a database do not change. To update one, drop it and create it again with the new expression.

- 694a3d3: A tenant-scoped API key can now purge a pending child tenant in its own subtree, for example after storage provisioning fails. Before, only an operator key could remove it. `DELETE /api/v1/tenants/:id` on such a tenant now returns the tenant state error (409) instead of 403. Archived and suspended tenants are still refused by the scope check.
- 694a3d3: `POST /api/v1/tenants` now removes the schema or database it provisioned when activation of the new tenant fails. Before this change, the storage stayed behind, and purging the pending tenant did not remove it. The tenant stays `pending`, and the response is `TENANT_PROVISIONING_FAILED` with `details.stage` set to `"activation"`. If the removal also fails, `details.storage_removed` is `false`, and an operator must drop the storage by hand. If the activation reports an error but the tenant is `active`, the route returns the active tenant and keeps its storage. If the route cannot read the tenant after the activation error, it also keeps the storage and returns the original error. Check the tenant's status: if it is `pending`, purge it and drop its storage by hand.

  `TenantProvisioningError` has a new optional second argument that names the failed stage. Its `details` now include `stage` (`"provisioning"` or `"activation"`), and `storage_removed` for the activation stage.

- Updated dependencies [9ed3e01]
- Updated dependencies [b47f84f]
- Updated dependencies [7e9ebcf]
- Updated dependencies [329cb16]
- Updated dependencies [b47f84f]
- Updated dependencies [b47f84f]
- Updated dependencies [e7e7b74]
- Updated dependencies [329cb16]
- Updated dependencies [cd7b950]
- Updated dependencies [7e9ebcf]
- Updated dependencies [9ed3e01]
- Updated dependencies [694a3d3]
- Updated dependencies [694a3d3]
- Updated dependencies [cd7b950]
- Updated dependencies [694a3d3]
  - @stratum-hq/lib@1.4.0
  - @stratum-hq/core@1.4.0

## 1.1.0

### Minor Changes

- dca0826: Create tenants with their own schema or database as pending until provisioned, and drop that storage on purge (GHSA-jhhc-cm2c-jh27).

### Patch Changes

- dca0826: Harden API key lifecycle, JWT binding and rate limiting (GHSA-rqvw-c6qr-6x37).
- dca0826: Harden control-plane authorization for tenant-scoped callers (GHSA-76p7-8h5v-7qxr).
- dca0826: Harden JWT secret startup checks (GHSA-rqvw-c6qr-6x37).
- dca0826: Harden tenant isolation in the schema-per-tenant and database-per-tenant strategies and the Prisma and Drizzle adapters (GHSA-jhhc-cm2c-jh27). Behavior change: the schema-per-tenant `search_path` is now the tenant schema alone, without `public`; queries that call extension functions or types from another schema must schema-qualify them or opt that schema in with the new `extraSearchPath` option.
- dca0826: Harden policy evaluation, revocation and audit handling in the library (GHSA-wf22-q48q-4cjq).
- dca0826: Harden tenant resolution in the SDK middleware and align the tenant context response with the documented shape (GHSA-4m57-6j5q-w3fv). `jsonwebtoken` is now declared as an optional peer dependency of `@stratum-hq/sdk`, needed only when `jwtSecret` is used.
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
- Updated dependencies [dca0826]
  - @stratum-hq/lib@1.3.0
  - @stratum-hq/core@1.3.0

## 1.0.1

### Patch Changes

- Bump `@fastify/swagger-ui` to clear two real advisories in its `@fastify/static` dependency (non-canonical-path authorization bypass, route-guard bypass via path traversal). The published package previously pinned `@fastify/swagger-ui: ^5.2.0`, whose `@fastify/static` range could never reach the patched version. No API or behavior change to the `/api/docs` route.
- Updated dependencies [36f69d8]
  - @stratum-hq/core@1.2.1
  - @stratum-hq/lib@1.2.1

## 1.0.0

### Major Changes

- 5e87692: Unify API-key scope resolution and make scope checks hierarchical (FR-53, #132).

  Two authorization-semantics changes land together:
  - **Hierarchical scopes.** Scope requirements are now checked with a rank
    comparison (`read` < `write` < `admin`) instead of flat set membership, so
    `admin` implies `write` implies `read`. A key minted as `["admin"]` or
    `["write"]` now satisfies the lower-scope routes it previously failed. A new
    `scopeSatisfies(granted, required)` helper in `@stratum-hq/core` is the single
    scope-check primitive; the control-plane authorize middleware uses it. This
    changes same-tenant behavior by scope level only and does not alter any
    cross-tenant boundary.
  - **Single scope source.** `validateApiKey` (the auth boundary) and
    `resolveKeyScopes` now resolve scopes through one `resolveEffectiveScopes`
    function: an assigned role's scopes govern; otherwise the key's own column
    scopes apply; a key with neither defaults to `["read"]`. Previously
    `validateApiKey` read the `api_keys.scopes` column and ignored an assigned
    role, so assigning a role had no effect on control-plane authorization.
    Assigning a role now governs the key's authorization everywhere, which can
    narrow a key whose role is narrower than its column scopes. Keys without a role
    are unaffected.

  Both are breaking changes to authorization behavior; audit any key that carries a
  role alongside column scopes, and mint keys with the scopes the caller actually
  needs. See the migration guide sections 5.2 and 5.3 in `docs/v1.0-api-surface.md`.

### Minor Changes

- c17b1a5: Add an `exports` map to `@stratum-hq/control-plane` and `@stratum-hq/cli` so deep imports no longer resolve (#219, from the #133 v1.0 surface review).

  Neither package is a JS import surface: `@stratum-hq/control-plane` is a deployable server whose `index` calls `main()` on import (its 1.0 contract is the HTTP REST API and OpenAPI document), and `@stratum-hq/cli` is a bin whose contract is its command surface. Both now expose only their documented entry (`.`) and block accidental deep imports such as `@stratum-hq/control-plane/dist/routes/...`. The `stratum` bin and `node dist/index.js` startup are unchanged. If you deep-imported internals from either package (never a supported path), import from the package entry instead.

### Patch Changes

- b55ae70: Correct and complete package metadata for the npm registry listing.

  Every published package now declares `license` (MIT), `author`, `homepage`, and
  `bugs`. Runtime packages declare `engines` (Node >=20) to match the project's
  support policy; this fixes `@stratum-hq/cli`, which previously declared Node >=18.
  `@stratum-hq/mysql` and `@stratum-hq/mongodb` gain the `keywords` array they were
  missing. No runtime code changes.

- 4adcbb5: Stop shipping test files in published tarballs. tsc-built packages now exclude **tests** directories and .test/.spec files from compilation, so dist and the tarball contain only real package output. The create package, which ships source for its ./matrix export, excludes tests via .npmignore instead. The vitest runner is unaffected and still runs tests from src.
- Updated dependencies [b55ae70]
- Updated dependencies [4eb1c52]
- Updated dependencies [c17b1a5]
- Updated dependencies [c17b1a5]
- Updated dependencies [3fa212b]
- Updated dependencies [86dfbe1]
- Updated dependencies [5e87692]
- Updated dependencies [f071f49]
- Updated dependencies [4adcbb5]
- Updated dependencies [c17b1a5]
  - @stratum-hq/lib@1.0.0
  - @stratum-hq/core@1.0.0

## 0.4.0

### Minor Changes

- ab53239: Enforce default-deny authorization on the control plane. Every route must declare its tenant scope; a route that declares none is refused, so a route added without a guard fails closed rather than serving data.
- f96c3b4: Scope the config diff and role administration routes to the caller key's subtree. A tenant-scoped API key may now diff and administer roles only within its own tenant and descendants: the config diff authorizes both compared tenants (query `tenant_a`/`tenant_b`), role create/list authorize the tenant read from the body/query, and the role-by-id and role-assignment routes authorize the target role's and API key's owning tenant. Global operator keys (tenant_id null) keep full access.

### Patch Changes

- 4c53aa5: Harden control-plane authorization. Admin-scope enforcement is evaluated from the resolved request path. Tenant creation is confined to the caller's key scope: a tenant-scoped key may only create tenants within its own subtree and may not create new root tenants, while global (operator) keys remain unrestricted. The batch create route is authorized the same way as single create.
- Updated dependencies [eaffc2d]
- Updated dependencies [f96c3b4]
- Updated dependencies [718d977]
- Updated dependencies [abc555d]
- Updated dependencies [e46ffeb]
  - @stratum-hq/lib@0.6.0

## 0.3.0

### Minor Changes

- Security hardening release plus ecosystem polish: NestJS ALS context-leak fix, SSRF-safe webhook validation, production JWT/HKDF enforcement, fail-closed ORM adapters, SHA-pinned CI (#84); `create --preset` architecture with ORM-aware generators and Stack Wizard (#85); scaffolded projects now target Next 15 / React 19 / NestJS 11; MIT LICENSE and READMEs shipped in every package; dependency security bumps across the workspace.

### Patch Changes

- Updated dependencies
  - @stratum-hq/core@0.3.0
  - @stratum-hq/lib@0.3.0

## 0.2.4

### Patch Changes

- Security hardening: fix NestJS tenant context leak, SSRF bypass in webhook delivery, RLS session scoping, fail-closed DB adapters, JWT secret hardening, tenant endpoint scoping, Knex INSERT injection, GitHub Actions pinning
- Updated dependencies
  - @stratum-hq/lib@0.2.4
