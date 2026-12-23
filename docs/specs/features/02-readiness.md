---
id: readiness
feature: 2.0 readiness and guides
epic: "Epic 2: Readiness and guides"
status: built
issues: [668, 669, 670, 671, 672, 673, 716, 722, 723, 725]
mockups: []
---

## Purpose

1.11 shows each user what to change before 2.0. It also adds a check for unpatched PostgreSQL servers and two guides that the docs do not have.

## User stories

- As an application developer, I want a warning for each thing that 2.0 removes, so that I can change it in 1.x.
- As a database operator, I want one command that says if the database is ready for 2.0.
- As a database operator, I want to know that my PostgreSQL server misses a row-security fix.
- As a new user, I want to use Better Auth or a connection pooler with Stratum without guesses.

## Functional requirements

- FR-readiness-1: Each API in the table "Deprecated APIs" emits one deprecation warning per process at its first use.
- FR-readiness-2: `stratum doctor` reports each item in the table "Readiness checks".
- FR-readiness-3: `stratum doctor --target 2.0` exits with 1 when a readiness check fails.
- FR-readiness-4: `stratum doctor` without `--target` reports a failed readiness check as a warning and keeps its exit code.
- FR-readiness-5: `stratum doctor` warns when the server version is below the version in the table "Patched PostgreSQL versions".
- FR-readiness-6: The docs have a guide for Better Auth.
- FR-readiness-7: The docs have a page about connection poolers.
- FR-readiness-8: An integration test runs the tenant isolation tests through PgBouncer in transaction mode.
- FR-readiness-9: In 1.11, `migrate()` and `migrateAllSchemas` make no change to a schema that has the 2.0 migration.

## User flows

```mermaid
flowchart TD
  A[Upgrade to 1.11] --> B[Run the application]
  B --> C{Deprecation warning?}
  C -->|yes| D[Change the code as the warning says]
  D --> B
  C -->|no| E["stratum doctor --target 2.0"]
  E --> F{Exit code}
  F -->|1| G[Do the action of each failed check]
  G --> E
  F -->|0| H[Ready for 2.0]
```

1. The developer upgrades to 1.11 and runs the application and its tests.
2. The developer changes the code for each warning.
3. The operator runs `stratum doctor --target 2.0` with the admin login.
4. For each failed check, the operator does the action that the output names.
5. When the exit code is 0, the database is ready.

## Screens & states

Only terminal output. Each check prints one line with a status (`pass`, `warn` or `fail`), a label and a summary. A failed check prints one more line with the action.

## Behaviour rules

### Deprecated APIs

| API | Package | Replacement |
|---|---|---|
| `new Stratum()` without `adminPool` | lib | `adminPool` (a warning exists) |
| `withRlsBypass` | db-adapters | A pool of the admin login (a warning exists) |
| `allowLegacyKeyHashes` not set, with an HMAC secret | lib, control-plane | Rotate the keys, then set `false` |
| `deleteTenant` | lib, sdk | `archiveTenant`, or `purgeTenant` for a permanent removal |
| `drizzleWithTenantScope` | db-adapters | `drizzleWithTenant` or `DrizzleAdapter` |
| `SequelizeAdapter`, `sequelizeWithTenantScope` | db-adapters | A transaction that sets the tenant, as `@stratum-hq/create` generates it |
| `dropTenantView`, `setTenantSession` | mysql | The scoped methods of the shared adapter |
| Node.js below 22.12 | lib, control-plane, cli | Node.js 22.12 or later |

- A constant or type cannot emit a warning. `SUPPORTED_ISOLATION_STRATEGIES_V1` and `TENANT_PURGED` keep their `@deprecated` tag. The migration guide lists them.
- `withSchemaTenant` and `createTenantView` need no new warning, because they always throw. The migration guide lists them.
- The implementer checks each replacement name in the table against the exports of the package.
- A warning has a code that starts with `STRATUM_`, so that a user can filter it.
- The control plane calls `deleteTenant` for `DELETE /api/v1/tenants/:id`. This call must not emit the warning. The class `Stratum` gets the `@internal` method of [Prisma and removed names](06-prisma-and-names.md) for this in 1.11.

### Readiness checks

| Check | Fails when | Action in the output |
|---|---|---|
| Migrations | A 1.x migration is missing, a name in `_migrations` that has the form of a Stratum name is not known, or a Stratum table or function of a recorded migration is missing. The old name `002_sort_order.sql` is known. | Run the migrations of 1.11, use a newer release, or restore the object from a backup |
| Admin login | The login is not a superuser and not a member of the control role | The `GRANT` statement |
| Owner | The login is not a superuser and not a member of the owner of each Stratum table and function. The functions of the control role are excluded. | The statement that changes the owner |
| Integrity | The integrity check of 1.11 finds an object | The list of the findings |
| Control role | The control role is not applied, or the login of `--database-url` is the control role or a member of it | The statements to run first, and `stratum db roles --apply` |
| Legacy switch | The switch is on | `stratum db lock` |
| Policies | A policy or function that the Stratum migrations did not create reads `app.bypass_rls` or calls `stratum_legacy_bypass()` | The names of the policies and functions, and of each other object that depends on `stratum_legacy_bypass()`, for example a view |
| Legacy key hashes | An active API key has a legacy key hash and `STRATUM_API_KEY_HMAC_SECRET` is set | The number of keys, and the link to the rotation steps |
| Path column | An object outside Stratum depends on `tenants.ancestry_ltree` | The names of the objects |
| Server version | The server is older than PostgreSQL 16 | Upgrade the server |
| Webhooks | A webhook subscribes to `tenant.purged` | The IDs of the webhooks |
| Node.js version | Node.js is older than 22.12 | Upgrade Node.js |

- A check that cannot run, for example without the admin login, fails with `--target 2.0`. It never reports a pass.
- Legacy key hashes: when an active key has a legacy hash and `STRATUM_API_KEY_HMAC_SECRET` is not set, the check cannot decide, so it fails. The action is to set the variable to the value of the application.
- The control role is applied when the row-level security of each Stratum table is as `stratum_apply_control_role()` makes it. This includes the policies, the enabled and forced flags, the functions of the control role and its rights. A policy that is not from Stratum does not fail this check.
- A check that counts rows passes only when the login can read each row of the table.
- A printed statement never gives the application login a right of the admin login.
- The checks cover each schema that contains Stratum tables. The output names the schema. A copy of the table `tenants` alone does not make a Stratum schema.
- A Stratum migration name has three digits and an underscore at its start. An application can keep other names in `_migrations`. The checks ignore them.
- The checks for the policies cover all schemas of the database.
- These checks and the preconditions of [2.0 schema](03-schema.md) use the same conditions. If the checks pass, the 2.0 migration does not refuse the database.

### Guard for 2.0 schemas

- `migrate()` in 1.11 stops without an error, and logs one line, when both conditions are true: `_migrations` has a name that starts with three digits from 100 to 999 and an underscore, and the table `tenants` of the schema has no column `ancestry_ltree`. The 2.0 migration removes this column. A name alone is not sufficient, because an application can keep its own names in `_migrations`. A later 1.11 patch can then not change a 2.0 schema.
- This guard is in 1.11.0. It cannot be added to a release that is already in use.

### Patched PostgreSQL versions

| Major version | Lowest patched version |
|---|---|
| 15 | 15.20 |
| 16 | 16.16 |
| 17 | 17.12 |
| 18 | 18.7 |
| 19 | 19.0 |

- The minor releases in the table contain the fixes for CVE-2026-120154 and CVE-2026-116311. Both concern row-level security. Source: <https://www.postgresql.org/support/security/>. The implementer reads this page again and updates the table before the release.
- The table is one constant in the CLI. It needs an update when PostgreSQL publishes a new fix for row-level security.
- The check reads `server_version_num`, not the text of `server_version`.
- A major version that is not in the table gets no result from this check.

### Better Auth guide

- The guide maps one Better Auth organization to one tenant and stores the tenant ID with the organization.
- The guide creates the tenant when the application creates the organization.
- The guide reads the active organization on the server from the session, and never from a value that the client sends.
- The guide says that Better Auth owns users, members and invitations.
- The implementer builds the example against the current version and cites it: <https://www.better-auth.com/docs/plugins/organization>.

### Pooler page

- The page covers PgBouncer, Neon, Supabase and Amazon RDS Proxy.
- The page says that the tenant context must be local to a transaction, and that `SET` for a session is not safe with transaction pooling.
- The page says that RDS Proxy pins a connection when a client calls `set_config(..., true)`. Source: <https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html>.
- The page recommends PgBouncer 1.26.2 or later. Source: <https://www.pgbouncer.org/changelog.html>.
- The page says which statements Stratum tests (PgBouncer) and which come from vendor docs (the others).

## Data touched

Reads only: `api_keys`, `webhooks`, `stratum_security`, and the PostgreSQL catalogs.

## Interfaces

- CLI: `stratum doctor [--target 2.0] [--admin-database-url <url>]`. An unknown target exits with 2 and prints the valid values.
- Node.js warnings: <https://nodejs.org/api/process.html#processemitwarningwarning-options>.
- CI: PgBouncer in transaction mode as a service of the integration job.

## Edge cases & failures

- The database is already on the 2.0 schema: `--target 2.0` prints that the database is migrated and exits with 0.
- The application login runs `doctor` alone: the checks on `api_keys` and `webhooks` cannot run. The output names `--admin-database-url`.
- Many instances of `Stratum` exist in one process: each warning appears one time.

## Acceptance criteria

- AC1 (FR-1): for each row of "Deprecated APIs", a test uses the API two times and sees exactly one warning with the expected code.
- AC2 (FR-1): a request to `DELETE /api/v1/tenants/:id` emits no deprecation warning.
- AC3 (FR-2, FR-3): for each readiness check except the server version and the Node.js version, an integration test creates the failing state, sees the check fail with exit code 1, does the action, and sees exit code 0.
- AC4 (FR-2): a unit test covers the server version and the Node.js version check. An integration test finds a failed check in a tenant schema and names the schema.
- AC5 (FR-4): the same failing states give the exit code of 1.10 without `--target`.
- AC6 (FR-5): the versions 15.19, 16.15, 17.11 and 18.6 give a warning. 15.20, 16.16, 17.12, 18.7 and 19.0 do not.
- AC7 (FR-6, FR-7): the docs site builds with both pages. The code of the Better Auth guide passes a type check in CI.
- AC8 (FR-8): the isolation tests pass through PgBouncer with `pool_mode = transaction` and a pool of one server connection. A session-level `SET` in the same setup makes them fail.
- AC9 (FR-9): on a schema with the name `100_test.sql` in `_migrations`, no column `tenants.ancestry_ltree` and one missing 1.x migration, `migrate()` and `migrateAllSchemas` succeed, and the schema dump does not change.

## Out of scope

- A change from `set_config` to `SET LOCAL` for RDS Proxy.
- An automatic code change (codemod).

## Open questions

None.
