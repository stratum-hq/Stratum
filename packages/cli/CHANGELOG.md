# @stratum-hq/cli

## 0.13.0

### Minor Changes

- f3832c1: A command that reads the Stratum tables across tenants needs the admin login.

  - `stratum doctor` and `stratum generate api-key` exit with code 1 without
    `DATABASE_ADMIN_URL` or `--admin-database-url`. So does `stratum migrate
--tenant` in a database that has the Stratum `tenants` table. The admin login
    must be a superuser or a member of the control role.
  - `stratum db lock` and `stratum db unlock` are removed.
  - `stratum doctor` exits with code 1 when the admin login cannot act as the
    control role, when a Stratum table has no forced row-level security, when a
    Stratum policy is missing or changed, and when a policy reads
    `app.bypass_rls` or calls `stratum_legacy_bypass()`.
  - `stratum doctor` also exits with code 1 when the application login is a
    superuser, has `BYPASSRLS`, is a member of the control role or is the admin
    login, and when a permissive policy that is not from Stratum, on a Stratum
    table, does not filter by tenant.
  - `stratum doctor`, `health`, `generate api-key`, `migrate` and `scan` find the
    Stratum tables also in a schema other than `public`. `--schema` names the
    schema when more than one has them.
  - `stratum scan` and `stratum migrate` report a table with such a policy as not
    isolated, and `migrate` refuses it.

- fcf849e: `stratum scaffold docker`: the application login `stratum_app` no longer creates or owns tables.

  - `stratum-init-db.sql` no longer creates the schema `stratum_app`. The bootstrap superuser `stratum` creates the tables of your application, and default privileges give `stratum_app` `SELECT`, `INSERT`, `UPDATE` and `DELETE` on them, and use of their sequences.
  - Run your migrations with `DATABASE_SUPERUSER_URL`, not with `DATABASE_URL`. `stratum scaffold env` and `stratum init` write that variable as a comment.

  An existing database volume does not change. To start with the new setup, use a new volume.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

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

- 8c950c1: The CLI works on the 2.0 schema. It no longer has the readiness checks for the
  upgrade. On a 1.x schema, `stratum doctor` exits with code 1 and names the
  command: `npx @stratum-hq/cli@0.12 doctor --target 2.0`.
  `stratum doctor --target 2.0` does the same.

  - `stratum health` no longer requires the extensions `ltree` and `uuid-ossp`. It
    fails on a server below PostgreSQL 16.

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

- 8c950c1: Stratum needs no PostgreSQL extension, and no superuser for one.

  - `createPglitePool` loads no extension by default. A caller can still pass
    `extensions`. A PGlite data directory that 1.x made needs `ltree` and
    `uuid_ossp`: see the guide "Upgrade to 2.0".
  - The SQL files that `@stratum-hq/create` and `stratum scaffold docker` write
    create no extension.

- e7a6d3a: `bootstrapRolesSql()` and the SQL of `stratum db roles` first refuse a server
  below PostgreSQL 16, with a message that states the version of the server. The
  role model has no other code for older servers.

  `stratum db roles` prints its SQL in one transaction, so a failed statement
  changes nothing also with `psql`. `stratum doctor` fails on a server below
  PostgreSQL 16.

- f3832c1: Samples, generated files and messages show the 2.0 setup with an admin login
  and an application login. `stratum init` no longer writes
  `allowLegacyKeyHashes: false`, which is the default.
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [8c950c1]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [87e4080]
- Updated dependencies [87e4080]
- Updated dependencies [8c950c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
  - @stratum-hq/db-adapters@2.0.0
  - @stratum-hq/lib@2.0.0
  - @stratum-hq/core@2.0.0

## 0.13.0-rc.1

### Minor Changes

- f3832c1: A command that reads the Stratum tables across tenants needs the admin login.

  - `stratum doctor` and `stratum generate api-key` exit with code 1 without
    `DATABASE_ADMIN_URL` or `--admin-database-url`. So does `stratum migrate
--tenant` in a database that has the Stratum `tenants` table. The admin login
    must be a superuser or a member of the control role.
  - `stratum db lock` and `stratum db unlock` are removed.
  - `stratum doctor` exits with code 1 when the admin login cannot act as the
    control role, when a Stratum table has no forced row-level security, when a
    Stratum policy is missing or changed, and when a policy reads
    `app.bypass_rls` or calls `stratum_legacy_bypass()`.
  - `stratum doctor` also exits with code 1 when the application login is a
    superuser, has `BYPASSRLS`, is a member of the control role or is the admin
    login, and when a permissive policy that is not from Stratum, on a Stratum
    table, does not filter by tenant.
  - `stratum doctor`, `health`, `generate api-key`, `migrate` and `scan` find the
    Stratum tables also in a schema other than `public`. `--schema` names the
    schema when more than one has them.
  - `stratum scan` and `stratum migrate` report a table with such a policy as not
    isolated, and `migrate` refuses it.

- fcf849e: `stratum scaffold docker`: the application login `stratum_app` no longer creates or owns tables.

  - `stratum-init-db.sql` no longer creates the schema `stratum_app`. The bootstrap superuser `stratum` creates the tables of your application, and default privileges give `stratum_app` `SELECT`, `INSERT`, `UPDATE` and `DELETE` on them, and use of their sequences.
  - Run your migrations with `DATABASE_SUPERUSER_URL`, not with `DATABASE_URL`. `stratum scaffold env` and `stratum init` write that variable as a comment.

  An existing database volume does not change. To start with the new setup, use a new volume.

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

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

- 8c950c1: The CLI works on the 2.0 schema. It no longer has the readiness checks for the
  upgrade. On a 1.x schema, `stratum doctor` exits with code 1 and names the
  command: `npx @stratum-hq/cli@0.12 doctor --target 2.0`.
  `stratum doctor --target 2.0` does the same.

  - `stratum health` no longer requires the extensions `ltree` and `uuid-ossp`. It
    fails on a server below PostgreSQL 16.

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

- 8c950c1: Stratum needs no PostgreSQL extension, and no superuser for one.

  - `createPglitePool` loads no extension by default. A caller can still pass
    `extensions`. A PGlite data directory that 1.x made needs `ltree` and
    `uuid_ossp`: see the guide "Upgrade to 2.0".
  - The SQL files that `@stratum-hq/create` and `stratum scaffold docker` write
    create no extension.

- e7a6d3a: `bootstrapRolesSql()` and the SQL of `stratum db roles` first refuse a server
  below PostgreSQL 16, with a message that states the version of the server. The
  role model has no other code for older servers.

  `stratum db roles` prints its SQL in one transaction, so a failed statement
  changes nothing also with `psql`. `stratum doctor` fails on a server below
  PostgreSQL 16.

- f3832c1: Samples, generated files and messages show the 2.0 setup with an admin login
  and an application login. `stratum init` no longer writes
  `allowLegacyKeyHashes: false`, which is the default.
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [8c950c1]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [e7a6d3a]
- Updated dependencies [87e4080]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
- Updated dependencies [87e4080]
- Updated dependencies [87e4080]
- Updated dependencies [8c950c1]
- Updated dependencies [f3832c1]
- Updated dependencies [f3832c1]
  - @stratum-hq/db-adapters@2.0.0-rc.1
  - @stratum-hq/lib@2.0.0-rc.1
  - @stratum-hq/core@2.0.0-rc.1

## 0.12.0

### Minor Changes

- 9800081: Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.
- 9800081: `stratum doctor` reports if a database is ready for 2.0. `stratum doctor --target 2.0` exits with 1 when a readiness check fails, and each failed check names its action. Without `--target`, a failed readiness check is a warning and the exit code does not change. The checks compare the row-level security of every Stratum table, in each schema with Stratum tables, with the policies that Stratum creates. A check that counts rows passes only when the login can read every row. `lib` exports the queries of these checks.
- 9800081: `stratum doctor` warns when the PostgreSQL server is older than the release that has the row-level security fixes for its major version: 15.20, 16.16, 17.12, 18.7 or 19.0. The warning does not change the exit code.

### Patch Changes

- 9800081: The code that `stratum init` generates for `@stratum-hq/lib` makes `new Stratum()` with an `adminPool` from `DATABASE_ADMIN_URL` and with `allowLegacyKeyHashes: false`, so it emits no deprecation warning. It stops at start when `DATABASE_ADMIN_URL` is not set. The control role must be applied, and the login in that variable must be a member of it.
- 9800081: A generated Next.js application builds when it imports its generated database modules. It has a `next.config.mjs` that keeps the Stratum server packages, and Knex or Sequelize, outside the bundle. Its relative imports have no `.js` suffix. The README of `@stratum-hq/lib` documents the setting. For a Next.js project with the direct library, `stratum init` prints the setting to add. A generated project that constructs `Stratum` has random values for `STRATUM_ENCRYPTION_KEY` and `STRATUM_HKDF_SALT` in `.env.example`.
- 02912fb: Add custom domains for tenants.

  - `@stratum-hq/lib` has `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `listTenantDomains`. `exportTenantData` includes the domains of the tenant.
  - `@stratum-hq/core` has the type `TenantDomain`, the schema `TenantDomainNameSchema`, and the errors `TenantDomainConflictError` and `TenantDomainNotFoundError`.
  - Migration 035 creates the table `tenant_domains`. It has the row-level security of `api_keys`. If your Stratum schema has a table of your own with this name, rename it first.
  - Run the migrations before you deploy this version: `exportTenantData` reads the new table. If the login of your `Stratum` instance does not own the tables and you use no `adminPool`, grant it `SELECT, INSERT, UPDATE, DELETE` on `tenant_domains`.
  - Migration 035 applies the control role again, as `stratum db roles --apply` does. On every Stratum table it drops the policies that Stratum did not create, and creates the Stratum policies again. If you added a policy of your own, for example for a reporting login, create it again after the migration.
  - `stratum doctor` checks the policies of the new table.

- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [9800081]
- Updated dependencies [02912fb]
- Updated dependencies [02912fb]
- Updated dependencies [02912fb]
  - @stratum-hq/core@1.9.0
  - @stratum-hq/lib@1.11.0
  - @stratum-hq/db-adapters@1.7.0

## 0.11.3

### Patch Changes

- `stratum migrate <table>` checks the policies of the table it changes, also when that table is in the login's own schema. Before, it looked at `public` only and could report success for a table that stayed open.
- The generated Next.js proxy runs on every path that a route can serve. Before, paths that start with `/favicon.ico` kept the tenant headers that the client sent. Existing projects: change the matcher in `proxy.ts` (or `middleware.ts`) to `"/((?!_next/static/|_next/image$).*)"`.
- Updated dependencies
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
- Updated dependencies
- Updated dependencies [bca4b0c]
- Updated dependencies [bca4b0c]
- Updated dependencies
- Updated dependencies [bca4b0c]
- Updated dependencies
  - @stratum-hq/db-adapters@1.6.2
  - @stratum-hq/lib@1.10.2
  - @stratum-hq/core@1.8.1

## 0.11.2

### Patch Changes

- The Fastify plugin that `stratum init` writes for `@stratum-hq/lib` checks the tenant on the routes of your app. In an existing project, add the last statement of the new template to your `stratum-plugin.ts`.
- The CLI reads `--flag=value`. `generate api-key` stops on an empty or invalid `--tenant` and on an unknown option.
- 5adbdfa: The install hint of `scaffold prisma` names Prisma 7, because Prisma 8 removed the client extensions that the adapter uses.
- Updated dependencies [5adbdfa]
- Updated dependencies [5adbdfa]
- Updated dependencies
- Updated dependencies [5adbdfa]
  - @stratum-hq/lib@1.10.1
  - @stratum-hq/db-adapters@1.6.1

## 0.11.1

### Patch Changes

- 75e877f: `stratum init` and `stratum scaffold` now call the generated `app/api/stratum/[...path]/route.ts` the "Stratum API route" in their output and in the comments they write. "Proxy" now refers only to the Next.js 16 `proxy.ts` tenant check. `stratum init` names the file in which to implement `authorize()`. Behavior does not change.
- Updated dependencies [75e877f]
- Updated dependencies [75e877f]
  - @stratum-hq/db-adapters@1.6.0
  - @stratum-hq/lib@1.9.0

## 0.11.0

### Minor Changes

- c00e5d5: Move the Next.js templates to Next.js 16.

  `@stratum-hq/create` now generates Next.js projects with `next` `^16.3.8` and `react` `^19.2.0`. Every Next.js release before 16.3.0 bundles a `postcss` with published advisories. The tenant check is now `src/proxy.ts`, which exports `proxy` and runs on the Node.js runtime. It still verifies the JWT and still removes a client-sent tenant header. Generated Next.js projects need Node.js 20.9 or later. The generated `tsconfig.json` has the options that `next build` on Next.js 16 adds, so the first build does not change it.

  `stratum init` and `stratum scaffold nextjs` read the Next.js version of the project, from `node_modules/next` first, else from `package.json`. Next.js 16 and later get `proxy.ts`. Next.js 15 gets `middleware.ts`. When the version is unknown, they write `middleware.ts`, which Next.js 15 and 16 both run, and print the codemod that renames it. They never write one of the two files next to the other, even with `--force`: Next.js 16 refuses a project that has both, and Next.js 15 ignores `proxy.ts`.

  Existing projects need no change. Next.js 16 still runs `middleware.ts` and prints a deprecation warning. To move a project to `proxy.ts`, run `npx @next/codemod@canary middleware-to-proxy .`. The file must sit next to the app directory: `src/proxy.ts` for `src/app`, `proxy.ts` for `app`.

### Patch Changes

- Updated dependencies [92d8c9c]
- Updated dependencies
- Updated dependencies [0f7fdc6]
  - @stratum-hq/db-adapters@1.5.1
  - @stratum-hq/lib@1.8.1

## 0.10.0

### Minor Changes

- 99437c5: Commands for the opt-in role model of `@stratum-hq/lib` migration 032 (GHSA-mg93-96h7-h9fq).

  - `--admin-database-url` (or `DATABASE_ADMIN_URL`): `doctor`, `generate api-key` and `migrate --tenant` read and write Stratum's tables as the control role on that login. Without it they fall back to the legacy `app.bypass_rls` path with a warning, and once that path is closed they report that they could not run instead of reading zero rows.
  - New `stratum db roles`: prints the `bootstrapRolesSql()` SQL, or applies it with `--apply` (`--admin-role`, `--app-role`, `--control-role`, `--schema`) and reports the resulting role model. It moves only Stratum's own objects, never application tables.
  - New `stratum db lock` / `stratum db unlock`: turn the legacy `app.bypass_rls` switch off or on, as a member of the control role.
  - `doctor` and `health` report the role model: whether the control role is applied, whether the application login is limited to its share, whether the admin login can act as the control plane, and the legacy switch. `doctor` also reports policies that admit `app.bypass_rls` directly. These are warnings in 1.x.
  - `generate api-key` stores an HMAC hash when `STRATUM_API_KEY_HMAC_SECRET` is set, as the library does, so the key authenticates when legacy hashes are refused.
  - `--control-role` names the control role for the policy checks of `doctor`, `scan`, `migrate` and `health`.
  - `migrate` names the `REFERENCES` grant on `tenants` that its foreign key needs, when the login lacks it.
  - The policy checks now share their expression rules with `@stratum-hq/db-adapters`.
  - `doctor` reports how the RLS flags and policies of the Stratum tables differ from the canonical set ("Stratum policies"; a warning in 1.x).
  - `db roles --grant-references` also grants the application login `REFERENCES (id)` on `tenants`, for foreign keys from its own tables (opt-in).

- 99437c5: CLI exit codes, `scan --generate` output, `.env.stratum` contents and prompt behavior (#474).

  - `stratum health` now exits with code 1 when a check fails (a missing extension, a login with `BYPASSRLS`, PostgreSQL older than 14), as `stratum doctor` does. Warnings keep exit code 0. Scripts that ran `health` and ignored failures will now see a non-zero exit.
  - `stratum scan --generate` writes only SQL to stdout and the report to stderr, so `stratum scan --generate > migration.sql` produces a file that runs. The SQL adds the foreign key to `tenants(id)` only when that table exists.
  - `.env.stratum` from `stratum init` and `stratum scaffold env` now includes `DATABASE_ADMIN_URL` and random development values for `STRATUM_ENCRYPTION_KEY`, `STRATUM_HKDF_SALT` and `STRATUM_API_KEY_HMAC_SECRET`, with the rules that apply outside development.
  - `stratum scaffold docker` sets up the role model: a NOLOGIN `stratum_control` role, a non-superuser `stratum_admin` login that runs the migrations, and a `stratum_app` login without privileges on the Stratum tables, matching `docker/init-db.sql`. The compose file passes `DATABASE_ADMIN_URL` to the control plane.
  - `stratum migrate` exits with code 1 when stdin closes at a prompt instead of exiting 0 silently. Piped answers are read in full. `stratum init` offers a default for every question, which Enter accepts.
  - `stratum migrate --scan` suggests `stratum migrate <table>` only for tables that command accepts. `stratum migrate` now rejects table names that are not lowercase, which it could not migrate before either.
  - `NO_COLOR` turns off colors.
  - A long flag no longer takes a following short flag as its value (`scan --generate -d <url>`), and an error without a message prints its code.

- 99437c5: `stratum init` and `stratum scaffold nextjs` write the Next.js middleware and the `app/api/stratum` proxy route next to the project's app directory: into `src/` when the project keeps its app in `src/app` (or `src/pages`) and has no root `app/` or `pages/`. Previously they were always written to the output root, where Next.js does not run the middleware for a `src/app` project, and a root `app/` directory would take precedence over `src/app`. See GHSA-mg93-96h7-h9fq.
- 99437c5: `stratum db roles --apply` runs only as a superuser or as the `--admin-role` login, and the catalog queries of `db`, `doctor`, `health`, `scan`, `migrate` and `generate` are hardened; `doctor` and `health` warn when the application login can create schemas in the database while the admin login's `search_path` contains `"$user"` (GHSA-mg93-96h7-h9fq).
- 99437c5: Control role (GHSA-mg93-96h7-h9fq): `stratum db lock` refuses while the application login (the login of `--database-url` when an admin connection is given, or `--app-role`) is a member of the control role. `doctor` and `health` list the members of the control role and warn about members other than the admin login. `stratum scaffold docker` gives the application login its own schema instead of `CREATE` on `public`.
- 99437c5: `stratum doctor` checks `STRATUM_ENCRYPTION_KEY` and `STRATUM_HKDF_SALT` against the rules `@stratum-hq/lib` applies at startup: the key must be set, at least 32 bytes and not the built-in development key, and the salt must be set, hex, and not the built-in development salt. Outside `development` and `test` a broken rule is a failure, because Stratum refuses to start, and doctor exits 1. In `development` and `test` it is a warning. The old message, which said values would not be encrypted at rest, is gone: without a key, development and test use the built-in development key. (GHSA-mg93-96h7-h9fq)

### Patch Changes

- 99437c5: `stratum generate api-key` now refuses a `STRATUM_API_KEY_HMAC_SECRET` shorter than 32 bytes outside `development` and `test`, with the same message as `@stratum-hq/lib`, instead of storing a key hash the library would not start with. (GHSA-mg93-96h7-h9fq)
- 99437c5: `stratum playground` warns again when it falls back to the default database URL, and names the URL it uses (without the password). The check compared against an old default, so the warning never appeared. (#476)
- 99437c5: The policy checks of `doctor` and `scan` recognize the policies of `@stratum-hq/lib` migration 032: the legacy form of `tenant_isolation`, and a `stratum_control_plane` policy that applies to exactly the control role (from the `stratum.control_role` setting of the connection, default `stratum_control`). `doctor` reports whether the control-role hardening is active.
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
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [e1b2249]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
- Updated dependencies [99437c5]
  - @stratum-hq/db-adapters@1.5.0
  - @stratum-hq/lib@1.8.0
  - @stratum-hq/core@1.6.0

## 0.9.0

### Minor Changes

- 0c2ef75: `stratum doctor` reports tree depth as an advisory. Stratum accepts a tenant tree of any depth, so the check no longer fails above depth 20 and no longer calls 20 a limit. It reports the maximum depth, and warns when that depth is more than a threshold. The default threshold is 20. To change it, use `--depth-warning <n>` or the `STRATUM_DOCTOR_DEPTH_WARNING` environment variable. A deep tree alone no longer makes `doctor` exit with code 1.
- 0c2ef75: Add an opt-in subtree read scope to row-level security. A tenant context in the subtree scope reads the rows of its tenant and of every descendant. Writes stay limited to the exact tenant. The default scope does not change.

  - `@stratum-hq/lib`: migration 031 adds the function `stratum_subtree_tenant_ids()` and a `tenant_subtree_read` policy, for `SELECT` only, to exactly these tables: `config_entries` (rows with `sensitive = false` only), `permission_policies`, `abac_policies`, `roles`, `principal_roles`, `audit_logs`, `usage_events`, `consent_records`, `webhook_events`, `webhook_deliveries` and `tenants`. Credential-bearing rows stay exact-tenant: `api_keys`, `webhooks` and sensitive `config_entries` rows get no subtree read. `SELECT ... FOR UPDATE` and `FOR SHARE` in the subtree scope return the exact tenant's rows only. The function runs once per policy reference in a statement and its cost grows with the subtree, so each table needs an index on `tenant_id`. Migration 031 also refuses a change to the tree columns of `tenants` (`parent_id`, `ancestry_path`, `depth`, `ancestry_ltree`) unless the session has the RLS bypass, which the library's tree operations use, so a move through `moveTenant` changes the subtree at once and a tenant context cannot move itself. It pins the `search_path` of its functions, and of the parent cycle guard of migration 029, with `pg_temp` last. `runScopedJob` takes `{ scope: "subtree" }`.
  - `@stratum-hq/db-adapters`: `setTenantContext` and `withTenantContext` take `{ scope: "exact" | "subtree" }`. `createPolicy` and `createIsolationPolicy` take `{ subtreeRead: true }`. `dropPolicy` also drops `tenant_subtree_read`. The policy check accepts the subtree policy form when the function is unqualified or qualified with the schema of the `tenants` table.
  - `@stratum-hq/cli`: the policy check that `doctor`, `scan`, `migrate` and `health` use counts a table with the subtree policy as isolated when the function is unqualified or qualified with `public`, the schema the check reads.

### Patch Changes

- b737034: Improve the npm metadata so that npm search finds the packages. Each `description` now starts with the problem the package solves. Each package carries the same multi-tenancy keywords, including `multitenancy`. The `homepage` field now points at the package's page on https://docs.stratum-hq.org instead of a GitHub folder. The first lines of each README link the documentation. No code changes.
- a1bd9aa: Replace em dashes in user-visible text with ordinary punctuation. This touches READMEs, package descriptions, CLI output, control plane startup log messages, the text that `@stratum-hq/create` writes into generated projects, and the assertion messages in `@stratum-hq/test-utils`. The CLI `health` and `migrate` tables now print `no` instead of a dash for an unset flag. No behavior changes.
- Updated dependencies [b737034]
- Updated dependencies [a1bd9aa]
- Updated dependencies [0c2ef75]
  - @stratum-hq/lib@1.7.0
  - @stratum-hq/core@1.5.1

## 0.8.0

### Minor Changes

- 508c6b8: `stratum doctor` now finds tenant parent cycles that are already in the data. Migration 029 refuses a write that makes a cycle, but it does not repair a cycle that an earlier write left behind. The new check lists the tenants of each cycle and makes `doctor` exit with code 1. It links to the repair steps in the CLI docs. The repair is one SQL transaction: set `parent_id` of one tenant in the cycle to a tenant outside the cycle, or to `NULL`, then recompute `ancestry_path` and `depth` for the tree. `moveTenant` is not a safe repair for a cycle, because it starts from a stored path that the cycle can make wrong. The CLI docs now also list every `doctor` check.

### Patch Changes

- Updated dependencies [508c6b8]
- Updated dependencies [508c6b8]
  - @stratum-hq/lib@1.6.0

## 0.7.0

### Minor Changes

- 4c1686a: Isolation checks now verify what RLS policies filter on, and the Next.js templates take the tenant from a verified JWT (GHSA-p4wg-j8hh-9wh8).

### Patch Changes

- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
- Updated dependencies [4c1686a]
  - @stratum-hq/lib@1.5.0
  - @stratum-hq/core@1.5.0

## 0.6.0

### Minor Changes

- b47f84f: `stratum migrate <table>` now works on a table that already has rows. Before, the migration always rolled back on such a table, because it gave every existing row a placeholder tenant that the foreign key to `tenants` rejects.

  The new `--tenant <uuid>` flag assigns every existing row to that tenant. The flag is required when the table has rows; without it, the migration stops and changes nothing. The tenant must exist in the `tenants` table, and the nil UUID is rejected.

### Patch Changes

- b47f84f: `stratum migrate <table>` now rejects the name of a table that Stratum's own migrations create, such as `tenants` or `usage_events`. Before, the command added `tenant_id` and a `tenant_isolation` policy to that table.
- b47f84f: `@stratum-hq/lib` exports `STRATUM_TABLES`, the list of tables that Stratum's migrations create. `stratum scan` and `stratum migrate --all` now read this list to skip Stratum's own tables, so they no longer report `abac_policies`, `usage_events`, or `principal_roles` as application tables. `stratum scan --generate` no longer emits `CREATE POLICY` for a table that already has a `tenant_isolation` policy, so the generated script applies without error.
- b47f84f: Declare sibling `@stratum-hq/*` dependencies with caret ranges instead of `"*"` or `>=`. An install now gets a sibling version that has the API the package calls, and never a future major version.
- e7e7b74: Every `tenant_isolation` policy that Stratum generates now reads the tenant with `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`, the same form as the policies in Stratum's own migrations. This applies to `createPolicy` and `createIsolationPolicy` in `@stratum-hq/db-adapters`, to `stratum migrate` and the SQL from `stratum scan --generate`, and to `setupRLSForTable` in the control plane.

  On a pooled connection, the setting reads as `''` after the transaction that set it ends. Before, a query on that connection with no tenant context failed with `invalid input syntax for type uuid: ""`. Now the query returns no rows.

  Policies that already exist in a database do not change. To update one, drop it and create it again with the new expression.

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

## 0.5.0

### Minor Changes

- 1669fd7: Harden defaults in generated projects, CLI checks, React hooks and test helpers (GHSA-rrrp-gww6-44gr). Behavior changes: `StratumProvider`'s `apiKey` is optional and generated React code uses a server-side proxy instead; `TenantThemeProvider` ignores `customCss` that is not plain declarations; `assertConfigInheritance` now takes a Stratum instance instead of a pg pool.

### Patch Changes

- dca0826: Harden API key lifecycle, JWT binding and rate limiting (GHSA-rqvw-c6qr-6x37).
- Updated dependencies [dca0826]
  - @stratum-hq/core@1.3.0

## 0.4.1

### Patch Changes

- a4f2309: Fix the table scan so it can report orphan tables again.

  The internal-table filter in `scanTables` used `NOT LIKE '\_%'` inside a JavaScript template literal. JavaScript drops the backslash from the unrecognized `\_` escape, so Postgres received `NOT LIKE '_%'`, where a bare `_` is the single-character wildcard. That predicate is false for every non-empty table name, so the scan excluded all tables and `stratum scan`, `stratum migrate`, and `stratum doctor` never surfaced a table needing tenant isolation.

  The escape is now doubled (`NOT LIKE '\\_%'`) so Postgres receives a literal `\_%`. Genuine orphan tables are reported again, while only tables whose name starts with a literal underscore (internal tables) are skipped.

- Updated dependencies [36f69d8]
  - @stratum-hq/core@1.2.1

## 0.4.0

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

- c17b1a5: Read the CLI `--version` string from `package.json` at runtime (#219, from the #133 v1.0 surface review).

  `stratum --version` hardcoded `v0.2.1` while the package was `0.3.0`, so the reported version lied. It now reads the real version from the installed `package.json`.

- c17b1a5: Give the `@stratum-hq/db-adapters` barrel one consistent naming scheme for the tenant-context helpers (#219, from the #133 v1.0 surface review).

  The barrel previously exposed the same "run in tenant context" concept under colliding names patched over with `as` aliases. The 1.0 names use an `<orm>` prefix so no export is an alias workaround:
  - `withTenant` (Prisma) -> `prismaWithTenant`
  - `withDrizzleTenant` -> `drizzleWithTenant`
  - `withTenantScope` (Sequelize) -> `sequelizeWithTenantScope`
  - `withDrizzleTenantScope` -> `drizzleWithTenantScope`
  - `enableRLSMigration` (migration helper) -> `enableRLSForMigration` (distinct from the runtime `enableRLS`)

  Behavior is identical; only the exported names change. The `@stratum-hq/cli` and `@stratum-hq/create` scaffolding templates emit the new `prismaWithTenant` name. Update your imports to the new names.

- Updated dependencies [b55ae70]
- Updated dependencies [c17b1a5]
- Updated dependencies [c17b1a5]
- Updated dependencies [5e87692]
- Updated dependencies [4adcbb5]
- Updated dependencies [c17b1a5]
  - @stratum-hq/core@1.0.0

## 0.3.0

### Minor Changes

- Security hardening release plus ecosystem polish: NestJS ALS context-leak fix, SSRF-safe webhook validation, production JWT/HKDF enforcement, fail-closed ORM adapters, SHA-pinned CI (#84); `create --preset` architecture with ORM-aware generators and Stack Wizard (#85); scaffolded projects now target Next 15 / React 19 / NestJS 11; MIT LICENSE and READMEs shipped in every package; dependency security bumps across the workspace.

### Patch Changes

- Updated dependencies
  - @stratum-hq/core@0.3.0

## 0.2.4

### Patch Changes

- Security hardening: fix NestJS tenant context leak, SSRF bypass in webhook delivery, RLS session scoping, fail-closed DB adapters, JWT secret hardening, tenant endpoint scoping, Knex INSERT injection, GitHub Actions pinning
