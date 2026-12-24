---
id: schema
feature: 2.0 schema
epic: "Epic 3: 2.0 schema"
status: issued
issues: [674, 675, 676, 677, 678, 679]
mockups: []
---

## Purpose

2.0 changes the Stratum tables one time. It removes the legacy path from the policies. It removes the need for the extensions `ltree` and `uuid-ossp`, which the runtime code does not use and which can need a privilege that the user does not have. One migration makes all these changes, so that a database is on 1.11 or on 2.0, and never between them.

## User stories

- As a new user, I want to install Stratum without extension privileges.
- As a database operator, I want the migration to check everything first, so that a refusal leaves my database as it was.
- As a database operator, I want only a database role to give access across tenants, so that a session setting cannot do it.

## Functional requirements

- FR-schema-1: A new database gets the 2.0 schema from one baseline file.
- FR-schema-2: The baseline file uses no extension.
- FR-schema-3: An existing database gets the same schema from the 2.0 migration.
- FR-schema-4: `migrate()` checks all preconditions in the table "Preconditions" before its first write.
- FR-schema-5: The checks and all 2.0 changes to one schema run in one transaction.
- FR-schema-6: When a precondition fails, the database does not change, and the error names the failed preconditions with their actions.
- FR-schema-7: The 2.0 migration removes the legacy path from all policies and functions on the Stratum tables.
- FR-schema-8: The 2.0 migration removes `stratum_security` and `stratum_legacy_bypass()`.
- FR-schema-9: The 2.0 migration removes `tenants.ancestry_ltree`, its index, its triggers and their functions.
- FR-schema-10: The 2.0 migration changes each default `uuid_generate_v4()` on a Stratum table to `gen_random_uuid()`.
- FR-schema-11: The 2.0 migration removes the event `tenant.purged` from each stored webhook.
- FR-schema-12: Stratum does not drop an extension.
- FR-schema-13: `migrateAllSchemas` follows the same rules for each tenant schema.
- FR-schema-14: No package, example, Docker file or guide creates or requires the two extensions.
- FR-schema-15: The upgrade tests cover all starting points of [Foundation](00-foundation.md).

## User flows

```mermaid
flowchart TD
  A[migrate on the admin login] --> L[Take the migration lock]
  L --> B{Table tenants exists in the schema?}
  B -->|no| C{Control role can be applied?}
  C -->|no| X1[Stop: no change]
  C -->|yes| D[Run the baseline file and record all migration names]
  B -->|yes| E{2.0 migration recorded?}
  E -->|yes| Z[Nothing to do]
  E -->|no| F{All preconditions pass?}
  F -->|no| X2[Stop: no change, list each failure and its action]
  F -->|yes| G[Make all 2.0 changes in one transaction]
  G --> H[Record the 2.0 migration]
```

1. The operator runs `migrate()`, or starts the application with `autoMigrate`, on the admin login.
2. `migrate()` takes the migration lock and looks for the table `tenants` in the target schema.
3. In a new database, it applies the baseline file, with the control role, in one transaction. If it cannot apply the control role, it stops.
4. In an existing database without the 2.0 migration, it checks all preconditions.
5. If a precondition fails, it stops and lists the failures. The order of the checks is in "Preconditions".
6. If all preconditions pass, it makes the 2.0 changes in one transaction.

An existing database below 1.11 goes through 1.11 first:

```mermaid
flowchart LR
  A["1.0 to 1.10"] --> B[Upgrade to 1.11 and migrate]
  B --> C["stratum db roles --apply"]
  C --> D[Deploy with adminPool]
  D --> E["stratum db lock"]
  E --> F["stratum doctor --target 2.0"]
  F --> G[Upgrade to 2.0 and migrate]
```

## Screens & states

None.

## Behaviour rules

### Preconditions

| Precondition | Action in the error |
|---|---|
| The server is PostgreSQL 16 or later | Upgrade the server |
| `_migrations` contains each 1.x migration that the 2.0 package knows | Upgrade to the last 1.11 release and migrate |
| `_migrations` contains no name with the form of a 1.x name (`0`, two digits and an underscore) that the 2.0 package does not know. The known names include the old name `002_sort_order.sql`. An application can have names of another form. | Use a newer 2.x release |
| Each table and function that the 1.x migrations created exists | Restore the object |
| The login is a superuser or a member of the control role | The `GRANT` statement |
| The login is a superuser, or a member of the owner of each Stratum table and function. The functions of the control role are excluded. | The statement that changes the owner |
| The control role is applied, as [Readiness](02-readiness.md) defines it | `db roles --apply` |
| The integrity check of 1.11 finds nothing | The list of the findings |
| The legacy switch is off | `db lock` |
| No object outside the Stratum tables depends on `ancestry_ltree` | The names of the objects |
| No policy or function that the Stratum migrations did not create reads `app.bypass_rls` or calls `stratum_legacy_bypass()`, in any schema. No other object depends on that function. | The names of the objects |
| No object outside Stratum depends on another object that the 2.0 migration removes, for example a view on `stratum_security` | The names of the objects |

- `migrate()` checks the server version, then the migration names, then the login. If one of these fails, it reports this one and does no later check, because the later checks need a 1.11 schema. A lost table or function also stops alone. Then it does all other checks and lists each failure. The list is in the order in which the actions work.
- `stratum doctor` of 1.11 does not report the last row of the table. The two results differ there. `migrate()` also does not know the login of the application, so only `doctor` reports a wrong application login.
- The CLI of 2.0 has no readiness checks. `stratum doctor --target 2.0`, and `stratum doctor` on a 1.x schema, exit with 1 and name the command of the 1.11 CLI.
- The error links the guide section for PGlite. PGlite has no database URL for the CLI, so this section gives the SQL for `db roles` and `db lock`.
- The 2.0 migration refuses a database where the control role is not applied, also with `applyControlRole: true`. That option applies the control role only in a new database.
- The commands `db roles` and `db lock` in an error are complete commands for the CLI of the 1.11 release, for example `npx @stratum-hq/cli@0.12 db lock --schema public`. The 2.0 CLI cannot do these steps on a 1.11 schema. The implementer inserts the real version.
- PostgreSQL does not record that the body of a function, or a query of the application, uses a column. The migration guide tells the operator to search for `ancestry_ltree` in both.

### Files

- The 2.0 package contains the baseline file, the 2.0 migration and the list of the 1.x migration names. It does not contain the 1.x migration files.
- The name of the 2.0 migration starts with `100_`. Later 2.x migrations count up from there. 1.x keeps the numbers below 100.
- In a new database, `migrate()` records the names of all 1.x migrations and of the 2.0 migration.
- In a new database, a finding of the integrity check stops `migrate()`. 1.11 only gives a warning.

### Schema

- `tenants.ancestry_path`, `tenants.depth` and `tenants.parent_id` do not change. All tree queries already use them.
- The trigger that refuses a cycle stays. The trigger `guard_tenant_tree_columns` is created again, because its column list names `ancestry_ltree`. Its function no longer reads the column or the legacy path.
- `stratum_apply_control_role()` is created again without the removed objects. The table, function and hash lists of `role-model.ts` match the 2.0 schema.
- A setting `app.bypass_rls = 'on'` in a session has no effect and gives no error.
- A webhook that has only the event `tenant.purged` becomes inactive, because it can never receive a delivery.
- Existing IDs do not change.
- After the 2.0 migration, `migrate()` logs one time that Stratum no longer uses the two extensions and that other objects can use them.
- This feature removes or changes each test that uses the legacy path. The library accepts one pool until [Role model only](04-role-model-only.md), but a login that is not a superuser then has no access across tenants.

### Tenant schemas

- `migrateAllSchemas` checks and migrates each schema in its own transaction. A schema that fails is in `result.failed`, with its error. The other schemas continue, as in 1.x.
- The schemas migrate one after the other, because the preconditions read the policies of all schemas.
- `migrateAllSchemas` throws when its login cannot read every tenant. Without this check it reports success and migrates nothing.

## Data touched

| Object | Change |
|---|---|
| Policies on all Stratum tables with a tenant policy, and the policy `stratum_legacy_bypass` on `regions` | Created again without the legacy path, or removed |
| `stratum_security`, `stratum_legacy_bypass()` | Removed |
| `tenants.ancestry_ltree`, `idx_tenant_ancestry` | Removed |
| `maintain_ancestry_ltree()`, `propagate_ancestry_ltree()` and their triggers | Removed |
| `refuse_tenant_tree_column_change()`, `guard_tenant_tree_columns`, `stratum_apply_control_role()` | Created again |
| `id` default of `tenants`, `permission_policies`, `config_entries`, `api_keys`, `webhooks`, `webhook_events`, `webhook_deliveries`, `audit_logs`, `usage_events` | `gen_random_uuid()` |
| `webhooks.events`, `webhooks.active` | `tenant.purged` removed |

The implementer reads the list of defaults from `pg_attrdef` and does not trust this table alone.

## Interfaces

- `migrate(options)` and `migrateAllSchemas(options)`: no change of the signature.
- `@stratum-hq/db-adapters/pglite`: `createPglitePool` loads no extension by default.
- An error message of the preconditions starts with `[stratum] The 2.0 migration changed nothing:`.
- `gen_random_uuid()` is in the core of PostgreSQL since version 13: <https://www.postgresql.org/docs/current/functions-uuid.html>.
- `ALTER TABLE ... DROP COLUMN`: <https://www.postgresql.org/docs/current/sql-altertable.html>.

## Edge cases & failures

- The table `tenants` exists, but `_migrations` does not: `migrate()` stops with the text "The table tenants exists, but Stratum did not create it", because it can belong to the application.
- Two processes call `migrate()` on a new database at the same time: one runs the baseline file, and the other finds the recorded names.
- The migration cannot get a lock in the `lock_timeout` of the session: it fails without a change, and can run again.
- 1.11 processes run while the database is migrated: a 1.11 process with `adminPool` continues to work.
- The rows that the library and the HTTP API return for a tenant no longer contain `ancestry_ltree`. The migration guide lists this as a breaking change.
- A PGlite data directory of 1.x contains the two extensions. The guide shows how to pass `ltree` and `uuid_ossp` to PGlite for the dump, the restore and the migration. It creates the control role before the restore, because a dump does not contain roles.
- The type `ltree` is in a schema that is not on the search path: the migration does not depend on the search path.

## Acceptance criteria

- AC1 (FR-1, FR-2): `migrate()` succeeds on a server where the two extensions are not available.
- AC2 (FR-3, FR-15): each starting point goes through 1.11 and then 2.0. The upgrade test finds no difference between the result and a new database, on PostgreSQL 16, 18 and 19.
- AC3 (FR-3): the rows of each stored database are the same before and after the 2.0 migration, except for the removed column, the removed table and the event `tenant.purged`.
- AC4 (FR-4, FR-6): for each precondition, a test makes only that one fail. The schema dump and the rows before and after `migrate()` are the same. The error names the action.
- AC5 (FR-6): a test runs the printed `db roles` and `db lock` commands with the published CLI. `migrate()` succeeds after them.
- AC6 (FR-5): a test makes the last statement of the 2.0 migration fail. The schema dump before and after is the same.
- AC7 (FR-7, FR-8): a search of `pg_policies` and `pg_proc` in the Stratum schema finds no `bypass_rls`. The table and the function do not exist.
- AC8 (FR-7): with `SET app.bypass_rls = 'on'`, the application login sees only the rows of its current tenant in each table of the read list.
- AC9 (FR-9, FR-10): no default, trigger, function, index or column in the Stratum schema refers to `ltree` or `uuid_generate_v4`.
- AC10 (FR-11): a webhook with the events `tenant.purged` and `tenant.created` has only `tenant.created`. A webhook with only `tenant.purged` is inactive.
- AC11 (FR-12): the extensions exist after the migration of a database that had them.
- AC12 (FR-13): of three tenant schemas, one with a failed precondition is in `result.failed` and does not change. The other two are on the 2.0 schema.
- AC13 (FR-14): a search of the repository finds the two extension names only in the 2.0 migration, the precondition and message code of `migrate()`, changelogs, the migration guide and tests.
- AC14 (FR-1): on a new database with a login that cannot apply the control role, `migrate()` throws and creates no table.
- AC15: two parallel `migrate()` calls on a new database both succeed.
- AC16: the 1.11 library with `adminPool` passes its tenant, config and API key integration tests on a migrated database.
- AC17 (FR-4): for each precondition that a test can create, `stratum doctor --target 2.0` of 1.11 and `migrate()` of 2.0 give the same result.
- AC18 (FR-4): with the old name `002_sort_order.sql` in `_migrations`, `stratum doctor --target 2.0` of 1.11 exits with 0, and the database migrates.
- AC19 (FR-4): `migrate()` on PostgreSQL 15 fails and creates no table, also for a new database. The CI job starts a PostgreSQL 15 server for this test only.

## Out of scope

- A support claim for a PostgreSQL-compatible database.
- `uuidv7()`. PostgreSQL 16 and 17 do not have it.
- A down migration.

## Open questions

None.
