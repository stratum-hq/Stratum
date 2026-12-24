import type { Database, StackPreset } from "../matrix.js";

/** Names that each server keeps for itself, or that YAML does not read as text. */
const RESERVED_NAMES: Record<Database, RegExp> = {
  postgres: /^(pg_.*|public|none|template[01]|stratum_control|true|false|null)$/,
  mysql: /^(root|mysql|sys|information_schema|performance_schema|true|false|null)$/,
  mongodb: /^(admin|local|config|true|false|null)$/,
};

/**
 * Name of the database, and of the user the server image creates. A name that
 * starts with a digit or that is reserved gets a prefix. MySQL user names have
 * at most 32 characters. The other names have at most 63, with room for the
 * longest suffix: _stratum (PostgreSQL role) and _routing (MongoDB database).
 */
export function databaseName(projectName: string, database: Database): string {
  const name = projectName.replace(/[^a-z0-9]/gi, "_").toLowerCase();
  const safe = /^[0-9]/.test(name) || RESERVED_NAMES[database].test(name) ? `app_${name}` : name;
  return safe.slice(0, database === "mysql" ? 32 : 55);
}

/** Name of the non-superuser role a generated app connects as. */
export function postgresAppRole(dbName: string): string {
  return `${dbName}_app`;
}

/** Local development password for the generated application role. */
export const POSTGRES_APP_PASSWORD = "dev_app_password";

/**
 * Name of the login Stratum itself connects as: the library's adminPool,
 * which runs the Stratum migrations. It is a member of the control role of
 * @stratum-hq/lib migration 032, not a superuser.
 */
export function postgresStratumRole(dbName: string): string {
  return `${dbName}_stratum`;
}

/** Local development password for the generated Stratum login. */
export const POSTGRES_STRATUM_PASSWORD = "dev_stratum_password";

/**
 * SQL that creates the roles of the hardened role model of @stratum-hq/lib
 * (the "Hardening: separate admin and app roles" guide), as docker/init-db.sql
 * does. POSTGRES_USER is a superuser, and a superuser (or any BYPASSRLS
 * role) ignores every row-level security policy, FORCE included. So the app
 * gets its own role, Stratum gets its own login for its tables, and the
 * superuser is kept for bootstrap and the application's own migrations.
 */
export function postgresAppRoleSql(dbName: string, strategy?: string): string {
  const role = postgresAppRole(dbName);
  const stratum = postgresStratumRole(dbName);
  let strategyGrant = "";
  if (strategy === "schema") {
    strategyGrant = `
-- schema-per-tenant: each tenant has its own schema, which npm run
-- tenant:provision creates as the superuser. The app role cannot create
-- schemas. A schema named like a login comes first on that login's default
-- search path ("$user", public), so the Stratum login and the bootstrap
-- superuser search only public.
ALTER ROLE "${stratum}" IN DATABASE "${dbName}" SET search_path = public;
ALTER ROLE CURRENT_USER IN DATABASE "${dbName}" SET search_path = public;
`;
  } else if (strategy === "database") {
    strategyGrant = `
-- database-per-tenant: each tenant has its own database, which npm run
-- tenant:provision creates as the superuser. The app role cannot create
-- databases.
`;
  }
  if (strategy === "schema" || strategy === "database") {
    strategyGrant += provisionedTenantsSql(role, strategy);
  }
  return `
-- Stratum's control role (migration 032 of @stratum-hq/lib). Every Stratum
-- table gets a policy for it, and only its members reach rows across
-- tenants.
CREATE ROLE stratum_control NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT USAGE, CREATE ON SCHEMA public TO stratum_control;

-- Stratum's own login: pass it to the library as adminPool, which runs the
-- Stratum migrations, so it owns the Stratum tables. Not a superuser and no
-- BYPASSRLS: it reaches them as a member of stratum_control. Do not run the
-- Stratum migrations as the bootstrap superuser: the default privileges
-- below would give the app role write access to the Stratum tables. If that
-- happened, "stratum db roles --apply --app-role ${role}" removes it.
CREATE ROLE "${stratum}" WITH LOGIN PASSWORD '${POSTGRES_STRATUM_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
GRANT stratum_control TO "${stratum}" WITH INHERIT TRUE, SET TRUE;
GRANT CONNECT ON DATABASE "${dbName}" TO "${stratum}";
GRANT USAGE, CREATE ON SCHEMA public TO "${stratum}";

-- Application role. The app connects as ${role} (DATABASE_URL), never as the
-- bootstrap superuser (DATABASE_SUPERUSER_URL): a superuser or BYPASSRLS role
-- ignores every row-level security policy, FORCE included. It creates no
-- objects in public: the superuser creates the application's tables (its
-- migrations), and the app role reads and writes the ones the superuser
-- creates. It gets nothing on the tables ${stratum} creates; to let it read
-- Stratum's read list once Stratum has migrated, run:
--   stratum db roles --apply --admin-role ${stratum} --app-role ${role}
CREATE ROLE "${role}" WITH LOGIN PASSWORD '${POSTGRES_APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEROLE;
GRANT CONNECT ON DATABASE "${dbName}" TO "${role}";
GRANT USAGE ON SCHEMA public TO "${role}";
ALTER DEFAULT PRIVILEGES FOR ROLE "${dbName}" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${role}";
ALTER DEFAULT PRIVILEGES FOR ROLE "${dbName}" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${role}";

-- Only roles granted CREATE by name create objects in public. PostgreSQL 15
-- and later already start this way; older versions grant it to PUBLIC.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
${strategyGrant}`;
}

/** Name of the table that records each provisioned tenant of a schema or database preset. */
export const PROVISIONED_TENANTS = "provisioned_tenants";

/**
 * The record of provisioned tenants: the app reads a tenant's slug here, by
 * the tenant ID of a verified token, so a tenant's schema or database does
 * not follow a later change of its Stratum slug.
 */
function provisionedTenantsSql(role: string, strategy: string): string {
  return `
-- The provisioned tenants. npm run tenant:provision records each tenant here,
-- as the superuser, with the slug that names its ${strategy} (${strategy === "schema" ? "tenant_{slug}" : "stratum_tenant_{slug}"}).
-- The app looks the slug up here by the tenant ID of a verified token, so a
-- tenant keeps its ${strategy} when its Stratum slug changes, and a tenant that
-- is not provisioned reaches none. The app role only reads it.
CREATE TABLE ${PROVISIONED_TENANTS} (
  tenant_id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  provisioned_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON ${PROVISIONED_TENANTS} FROM "${role}";
GRANT SELECT ON ${PROVISIONED_TENANTS} TO "${role}";
`;
}

const POLICY_USING = "tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid";

/**
 * SQL that turns on row-level security for a table and creates its
 * tenant_isolation policy. A pooled connection reads the setting as '' after
 * a tenant transaction ends, or as NULL before the first one; NULLIF makes
 * both match no rows, where a bare ::uuid cast of '' raises an error.
 */
export function tenantIsolationPolicySql(table: string): string {
  return `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ${table};
CREATE POLICY tenant_isolation ON ${table}
  USING (${POLICY_USING})
  WITH CHECK (${POLICY_USING});
`;
}

/**
 * The schema of the application's tables in the Prisma and Drizzle rls
 * presets. prisma db push and drizzle-kit push change only the schemas that
 * their settings list, so they never drop or alter Stratum's tables in public.
 */
export const PRISMA_APP_SCHEMA = "app";

export function generatePresetInitSql(projectName: string, preset: StackPreset): string | null {
  const dbName = databaseName(projectName, preset.database);

  switch (preset.database) {
    case "postgres":
      return generatePostgresInit(projectName, dbName, preset);
    case "mongodb":
      // MongoDB does not use SQL initialization
      return null;
    case "mysql":
      return preset.strategy === "shared"
        ? generateMysqlSharedInit(projectName, dbName)
        : generateMysqlInit(projectName, dbName);
  }
}

function generatePostgresInit(projectName: string, dbName: string, preset: StackPreset): string {
  const strategy = preset.strategy;
  let rlsBlock = "";
  if (strategy === "rls") {
    rlsBlock = `
-- Row-Level Security for tenant isolation. Every tenant-scoped table needs a
-- tenant_id column, ENABLE and FORCE ROW LEVEL SECURITY, and a policy that
-- compares tenant_id with app.current_tenant_id, the setting that the
-- generated tenant helper sets for each tenant query. A table without a
-- policy is not filtered by tenant.
--
-- A pooled connection reads the setting as '' after a tenant transaction ends,
-- or as NULL before the first one. NULLIF makes both return no rows; a bare
-- ::uuid cast of '' raises an error.
-- FORCE makes the policy apply to the table owner too; without it, a table
-- created by the application role is not isolated for that role.
${rlsTables(preset.orm, dbName)}`;
  }

  return `-- Initialize ${projectName} database
-- Enable required extensions for Stratum multi-tenancy
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "ltree";

-- The ltree extension enables hierarchical tenant trees
-- uuid-ossp provides uuid_generate_v4() for tenant IDs
COMMENT ON DATABASE "${dbName}" IS 'Multi-tenant database for ${projectName}';
${postgresAppRoleSql(dbName, strategy)}${rlsBlock}`;
}

/**
 * The tenant-scoped tables of an rls preset and their policies. Prisma and
 * Drizzle create their tables after this file runs, so their policies are in
 * the files those tools read.
 */
function rlsTables(orm: string, dbName: string): string {
  if (orm === "prisma" || orm === "drizzle") {
    const role = postgresAppRole(dbName);
    const [tool, source, push, policies] =
      orm === "prisma"
        ? ["Prisma", "prisma/schema.prisma", "prisma db push", "prisma/rls.sql"]
        : ["drizzle-kit", "src/schema.ts", "drizzle-kit push", "sql/rls.sql"];
    return `--
-- The tables are created by ${tool} (${source}). npm run db:push
-- creates them and then applies their policies from ${policies}. They are
-- in their own schema, ${PRISMA_APP_SCHEMA}: ${push} changes only that schema, so it
-- never drops or alters Stratum's tables in public.
CREATE SCHEMA ${PRISMA_APP_SCHEMA};
GRANT USAGE ON SCHEMA ${PRISMA_APP_SCHEMA} TO "${role}";
ALTER DEFAULT PRIVILEGES FOR ROLE "${dbName}" IN SCHEMA ${PRISMA_APP_SCHEMA} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${role}";
ALTER DEFAULT PRIVILEGES FOR ROLE "${dbName}" IN SCHEMA ${PRISMA_APP_SCHEMA} GRANT USAGE, SELECT ON SEQUENCES TO "${role}";
`;
  }
  return `--
-- An example tenant-scoped table and its policy. The superuser running this
-- file owns the table; the app role reads and writes it through the policy.
CREATE TABLE notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notes_tenant_id_idx ON notes (tenant_id);
${tenantIsolationPolicySql("notes")}`;
}

/**
 * init.sql of the MySQL shared-table presets: an example tenant table, and an
 * app user that reads and writes rows but changes no schema. MySQL has no
 * row-level security, so the generated helper is the only tenant scope.
 */
function generateMysqlSharedInit(projectName: string, dbName: string): string {
  // In a GRANT, _ in a database name matches any character, and \_ only _.
  const grantDb = dbName.replace(/_/g, "\\_");
  return `-- Initialize ${projectName} database
-- MySQL setup for Stratum multi-tenancy: shared tables

-- Ensure utf8mb4 for the database
ALTER DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- An example tenant table. All tenants share it, and tenant_id names the
-- tenant of each row. Give every tenant table the same tenant_id column and
-- an index that starts with tenant_id. ascii_bin compares letter case
-- exactly, so "A" and "a" are different tenants. It ignores trailing spaces
-- (PAD SPACE), so the generated helper refuses a tenant ID with spaces.
CREATE TABLE IF NOT EXISTS notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  tenant_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX notes_tenant_id_idx (tenant_id, created_at)
);

-- The app user (MYSQL_USER in docker-compose.yml) gets ALL on this database
-- from the MySQL image, which names the database with _ escaped as \\_. The
-- app user keeps only SELECT, INSERT, UPDATE and DELETE: it creates, alters,
-- drops and truncates nothing. Create and change tables as the admin user in
-- DATABASE_SUPERUSER_URL.
REVOKE IF EXISTS ALL PRIVILEGES ON \`${grantDb}\`.* FROM '${dbName}'@'%';
REVOKE IF EXISTS ALL PRIVILEGES ON \`${dbName}\`.* FROM '${dbName}'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON \`${grantDb}\`.* TO '${dbName}'@'%';
`;
}

function generateMysqlInit(projectName: string, dbName: string): string {
  return `-- Initialize ${projectName} database
-- MySQL setup for Stratum multi-tenancy

-- Ensure utf8mb4 for the database
ALTER DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- The tenants: npm run tenant:provision adds each one. slug names the
-- tenant's own database (stratum_tenant_{slug}) or tables ({table}_{slug}),
-- and the app looks it up by the tenant ID of a verified token. Do not change
-- a slug: those names are fixed when the tenant is provisioned. ascii_bin
-- compares letter case exactly, so an ID in another letter case matches no
-- tenant. It ignores trailing spaces (PAD SPACE), so the generated app
-- refuses a tenant ID with spaces before it looks the ID up.
CREATE TABLE IF NOT EXISTS _stratum_tenants (
  id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(63) NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- The app user (MYSQL_USER in docker-compose.yml) gets ALL on this database
-- from the MySQL image, which names the database with _ escaped as \\_. The
-- app user only reads _stratum_tenants: it creates, alters and drops nothing.
-- npm run tenant:provision runs as the admin user and gives it read and write
-- access to each tenant's own tables or database.
REVOKE IF EXISTS ALL PRIVILEGES ON \`${dbName.replace(/_/g, "\\_")}\`.* FROM '${dbName}'@'%';
REVOKE IF EXISTS ALL PRIVILEGES ON \`${dbName}\`.* FROM '${dbName}'@'%';
GRANT SELECT ON \`${dbName}\`.\`_stratum_tenants\` TO '${dbName}'@'%';
`;
}
