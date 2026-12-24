# @stratum-hq/cli

Command-line tool for integrating [Stratum](https://github.com/stratum-hq/Stratum) into existing projects. It detects your framework, generates boilerplate, checks the database, and migrates tables to tenant isolation.

Read the documentation at [docs.stratum-hq.org/packages/cli](https://docs.stratum-hq.org/packages/cli/).

## Installation

```bash
npm install -g @stratum-hq/cli

# Or run without installing:
npx @stratum-hq/cli <command>
```

## Commands

### `stratum init`

Interactive setup wizard. Detects your framework and ORM from `package.json`, asks whether you want the direct library (`@stratum-hq/lib`) or the HTTP API + SDK (`@stratum-hq/sdk`), then generates config, middleware/plugin, database setup, and a `.env` template. Generates React provider, guards, and hooks when React is detected. Every question has a default, shown in brackets, that Enter accepts. If stdin closes before every question is answered, the command exits with code 1.

### `stratum health`

Validate that your database is ready for Stratum:

```bash
stratum health --database-url postgres://user:pass@host:5432/mydb
```

Checks connectivity, PostgreSQL version, the Stratum schema, the isolation and role checks of `doctor` (pass `--admin-database-url` to include the admin login), and RLS status on your tables. Exits with code 1 when a check fails, as `doctor` does; warnings keep exit code 0. `health`, `doctor` and `scan` check the tables in the schemas on the search path of the `--database-url` login, in `public` and in the Stratum schema.

### `stratum doctor`

Deep diagnostic of a database that runs Stratum: RLS and policies, the role model (control role applied, application login limited, admin login), indexes, orphaned tenants, parent cycles, stale and expired keys, encryption key, tree depth. It needs the admin login: pass `--admin-database-url` or set `DATABASE_ADMIN_URL`. `--depth-warning <n>` sets the tree depth above which it warns (default: `STRATUM_DOCTOR_DEPTH_WARNING`, else 20). Exits with code 1 without the admin login, and when a check fails, for example when the application login is not safe (the same definition as `enforceRls` of `@stratum-hq/lib`); warnings keep exit code 0. When a `role` setting makes a connection run as another role than its login, `doctor` and `health` check both. `doctor` warns when the PostgreSQL server is older than 16.16, 17.12, 18.7 or 19.0 (for its major version), because it then misses a fix for row-level security. The warning does not change the exit code.

This release does not check a 1.x database. Before you upgrade to 2.0, run `npx @stratum-hq/cli@0.12 doctor --target 2.0`. See the [CLI reference](https://docs.stratum-hq.org/packages/cli/#the-upgrade-from-1x-to-20).

### `stratum scan`

Report which application tables need tenant isolation, and write the SQL that adds it:

```bash
stratum scan                                        # report only
stratum scan --generate > migration.sql             # SQL on stdout, report on stderr
stratum scan --exclude users,sessions --generate > migration.sql
```

With `--generate` (`-g`), stdout carries only SQL, so the redirected file runs as is (`psql -f migration.sql`). `--exclude` takes a comma-separated list of tables to leave out. New `tenant_id` columns start out `NULL`; backfill them before you set them `NOT NULL`.

### `stratum migrate`

Add tenant isolation to existing tables:

```bash
stratum migrate --scan      # show RLS status for all tables
stratum migrate orders      # migrate a single table
stratum migrate --all       # migrate all unmigrated tables interactively
stratum migrate orders --tenant <tenant-uuid>   # assign existing rows to one tenant
```

Run `migrate` as the login that owns your tables: `--database-url "$DATABASE_SUPERUSER_URL"` in the setups that Stratum generates. The application login of these setups owns no table, so PostgreSQL refuses its change.

Each migration adds a `tenant_id UUID NOT NULL` column, enables `FORCE ROW LEVEL SECURITY`, creates a `tenant_isolation` policy, and indexes `tenant_id`. When a `tenants` table exists, the migration also adds a foreign key from `tenant_id` to `tenants(id)`, which needs the `REFERENCES` privilege on `tenants`; the command names the grant when it is missing.

If the table already has rows, each row needs a tenant. Give that tenant with `--tenant <uuid>`, and the migration assigns every existing row to it. The tenant must exist in the `tenants` table, and the command reads it on the admin login (`--admin-database-url` or `DATABASE_ADMIN_URL`). Without `--tenant`, the migration stops and changes nothing. With `--all`, the same `--tenant` applies to every table that has rows.

The command migrates application tables only. It rejects the name of a table that Stratum's own migrations create, such as `tenants`, and `--all` skips those tables. It takes table names of lowercase letters, digits and underscores; `migrate --scan` suggests `stratum migrate <table>` only for those, and `stratum scan --generate` covers the rest. If stdin closes at the confirmation prompt, the command exits with code 1 and changes nothing.

A table counts as isolated only when RLS is enabled and forced and its policies filter rows by tenant: every permissive policy on the table must compare `tenant_id` with the current tenant setting, `app.current_tenant_id`, in `USING` and in any `WITH CHECK`. No policy on the table may read `app.bypass_rls` or call `stratum_legacy_bypass()`. The policy's name does not matter. PostgreSQL combines permissive policies with OR, so one policy that admits other rows opens the whole table. `scan`, `migrate`, `health` and `doctor` report such a table with the policy that fails the check, and `migrate` does not replace policies you wrote: correct or drop that policy, then run the command again. `migrate --all` exits non-zero while any such table remains.

### `stratum generate api-key`

```bash
stratum generate api-key --name "web-app" --tenant <tenant-uuid> \
  --admin-database-url postgres://stratum_admin:pass@host:5432/mydb
```

The plaintext key is printed once and never stored. With `STRATUM_API_KEY_HMAC_SECRET` set, the key is stored with an HMAC hash, as `@stratum-hq/lib` stores it. The command needs the admin login (`--admin-database-url` or `DATABASE_ADMIN_URL`).

### `stratum db roles`

Set up the role model of `@stratum-hq/lib`:

```bash
stratum db roles --admin-role stratum_admin --app-role stratum_app            # print the SQL
stratum db roles --apply --admin-role stratum_admin --app-role stratum_app \
  --database-url <superuser url>                                              # apply it
```

`db roles` prints or applies `bootstrapRolesSql()`: it checks the Stratum tables for objects the migrations did not create, creates the NOLOGIN control role, makes the admin login a member, moves the Stratum objects the application login owns to the admin login (never your tables), applies the control role (re-creating every Stratum policy from the canonical set), and limits the application login to `SELECT` on the read list. See the [hardening guide](https://docs.stratum-hq.org/guides/hardening-roles/).

### `stratum playground`

```bash
stratum playground [--database-url <url>] [--cp-port 3001]
```

Starts the control plane and the demo app (API on 3200, web on 3300). Run it from the root of a clone of the Stratum repository; it uses the `control-plane` and `demo` workspaces.

### `stratum scaffold`

Generate framework-specific integration code without the full wizard:

```bash
stratum scaffold express   # SDK middleware + example routes
stratum scaffold fastify   # SDK plugin
stratum scaffold nextjs    # JWT-verifying proxy.ts on Next.js 16, middleware.ts on 15 + server helpers + layout
stratum scaffold react     # provider + guards + hooks
stratum scaffold prisma    # tenant-scoped Prisma client
stratum scaffold docker    # Docker Compose for Stratum + PostgreSQL
stratum scaffold env       # .env template with all variables
```

For Next.js, `init` and `scaffold nextjs` read the Next.js version from `node_modules/next`, else from `package.json`. Next.js 16 and later get `proxy.ts`. Next.js 15 gets `middleware.ts`. When the version is unknown, they write `middleware.ts`, which Next.js 15 and 16 both run. They never write one of the two files next to the other, because Next.js 16 refuses a project that has both.

`scaffold docker` writes a compose file and `stratum-init-db.sql`, which sets up the role model: the NOLOGIN `stratum_control` role, the admin login `stratum_admin` (a member of it, neither superuser nor `BYPASSRLS`), and the application login `stratum_app`, with no privilege on the Stratum tables until `stratum db roles --apply` grants the read list. `stratum_app` creates no table. Run the migrations of your own tables as the bootstrap superuser (`DATABASE_SUPERUSER_URL=postgres://stratum:stratum_dev@localhost:5432/stratum`): `stratum_app` gets `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the tables that it creates in `public`. An existing database volume does not change: start with a new volume.

`scaffold env` (and `init`) write `.env.stratum` with `DATABASE_URL`, `DATABASE_ADMIN_URL`, and new random values for `JWT_SECRET`, `STRATUM_ENCRYPTION_KEY`, `STRATUM_HKDF_SALT` and `STRATUM_API_KEY_HMAC_SECRET`. The values are for development: generate new ones for each environment, keep them in a secret manager, and keep them stable once data exists.

## Global Options

| Flag | Description |
|------|-------------|
| `--database-url`, `-d` | PostgreSQL connection string |
| `--admin-database-url` | Admin login, a member of the control role (default: `DATABASE_ADMIN_URL`); `doctor`, `generate api-key` and `migrate --tenant` need it |
| `--control-role` | Control role (default: the `stratum.control_role` setting, else `stratum_control`) |
| `--admin-role`, `--app-role`, `--apply` | Options of `db roles` |
| `--schema` | Schema of the Stratum tables; `doctor`, `health`, `generate api-key`, `migrate` and `scan` find it |
| `--grant-references` | `db roles`: also grant the application login `REFERENCES (id)` on `tenants`, for foreign keys from its tables (opt-in) |
| `--name` | Name for a generated API key |
| `--tenant` | Tenant ID for a generated API key |
| `--out` | Output directory for scaffolded files |
| `--force` | Overwrite existing files |
| `--generate`, `-g`, `--exclude` | Options of `scan` |
| `--depth-warning` | Option of `doctor` |
| `--cp-port` | Option of `playground` |

Set `NO_COLOR` to any non-empty value to turn off colors.

## Links

- Documentation: https://docs.stratum-hq.org/packages/cli/
- GitHub: https://github.com/stratum-hq/Stratum

## License

MIT © Christian Crank
