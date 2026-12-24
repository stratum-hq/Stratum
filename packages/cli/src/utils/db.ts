import pg from "pg";
import { PINNED_SEARCH_PATH, STRATUM_TABLES, pinnedQuery, schemaOfTable } from "@stratum-hq/lib";
import { DEFAULT_CONTROL_ROLE, evaluatePolicies, type PolicyRow } from "./policy-check.js";

/** The connection string used when neither --database-url nor DATABASE_URL is given. */
export const DEFAULT_DATABASE_URL = "postgres://stratum_app:stratum_dev@localhost:5432/stratum";

export function getConnectionString(flags: Record<string, string | boolean>): string {
  const explicit = flags["database-url"] || flags["d"];
  if (typeof explicit === "string") return explicit;

  const env = process.env.DATABASE_URL;
  if (env) return env;

  return DEFAULT_DATABASE_URL;
}

export async function connectDb(flags: Record<string, string | boolean>): Promise<pg.Pool> {
  const connectionString = getConnectionString(flags);
  const pool = new pg.Pool({ connectionString, max: 3 });

  // Test connection
  const client = await pool.connect();
  client.release();

  return pool;
}

/**
 * The connection string of the admin login: the `--admin-database-url` flag,
 * else DATABASE_ADMIN_URL, else undefined. An empty value counts as absent.
 * The admin login is the one behind the library's adminPool: a member of the
 * control role.
 */
export function getAdminConnectionString(flags: Record<string, string | boolean>): string | undefined {
  const explicit = flags["admin-database-url"];
  if (typeof explicit === "string" && explicit !== "") return explicit;
  return process.env.DATABASE_ADMIN_URL || undefined;
}

/** The error of a command that reads across tenants and has no admin login. It holds no connection string. */
const ADMIN_LOGIN_REQUIRED =
  "This command reads Stratum's tables across tenants, so it needs the admin login: " +
  "a login that is a member of the control role.\n" +
  "  Set DATABASE_ADMIN_URL or pass --admin-database-url <url>.\n" +
  "  See https://docs.stratum-hq.org/guides/hardening-roles/";

/**
 * Return the connection string of the admin login.
 *
 * @throws Error - No admin login is configured.
 */
export function requireAdminConnectionString(flags: Record<string, string | boolean>): string {
  const connectionString = getAdminConnectionString(flags);
  if (connectionString === undefined) throw new Error(ADMIN_LOGIN_REQUIRED);
  return connectionString;
}

async function openAdminDb(connectionString: string): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString, max: 3 });
  try {
    const client = await pool.connect();
    client.release();
  } catch (err) {
    await pool.end().catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Admin database connection failed: ${msg}`);
  }
  return pool;
}

/** Connects to the admin login, or returns undefined when none is configured. */
export async function connectAdminDb(flags: Record<string, string | boolean>): Promise<pg.Pool | undefined> {
  const connectionString = getAdminConnectionString(flags);
  return connectionString === undefined ? undefined : openAdminDb(connectionString);
}

/**
 * Connect to the admin login.
 *
 * @throws Error - No admin login is configured, or the connection fails.
 */
export async function requireAdminDb(flags: Record<string, string | boolean>): Promise<pg.Pool> {
  return openAdminDb(requireAdminConnectionString(flags));
}

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The value of a role-name flag such as `--control-role`, or undefined when
 * the flag is absent. Throws when it has no value or is not a plain
 * lowercase identifier, the names Stratum accepts for its roles.
 */
export function roleFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`--${name} needs a value: --${name} <role>`);
  if (!ROLE_NAME.test(value)) {
    throw new Error(`Invalid --${name} "${value}": use lowercase letters, digits and underscores`);
  }
  return value;
}

/**
 * The control role that the policy checks accept: the
 * `--control-role` flag, else the connection's stratum.control_role setting
 * (ALTER DATABASE ... SET), else stratum_control. Returns undefined for the
 * setting and default, which the queries read themselves.
 */
export function controlRoleFlag(flags: Record<string, string | boolean>): string | undefined {
  return roleFlag(flags, "control-role");
}

/**
 * Runs `fn` in a transaction on `pool`, with the search path pinned to
 * pg_catalog (see PINNED_SEARCH_PATH in @stratum-hq/lib): the CLI often runs
 * as a superuser or the admin login, and its queries must not resolve
 * functions or operators that other roles created in a schema on the search
 * path. `fn` names Stratum's tables with `schema`.
 */
async function inTransaction<T>(pool: pg.Pool, fn: CrossTenantFn<T>, stratumSchema: string | null): Promise<T> {
  const schema = quoteIdent(stratumSchema ?? (await schemaOfTable(pool)) ?? "public");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path = ${PINNED_SEARCH_PATH}`);
    const result = await fn(client, schema);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The tables whose presence makes a schema the Stratum schema. */
const CORE_TABLES = ["tenants", "config_entries", "permission_policies", "api_keys"];

/** Return each schema that has all of CORE_TABLES. */
export async function stratumSchemas(pool: pg.Pool): Promise<string[]> {
  const res = await pinnedQuery<{ nsp: string }>(
    pool,
    `SELECT n.nspname::text AS nsp
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND c.relname = ANY ($1::text[]) AND n.nspname NOT LIKE 'pg\\_%'
      GROUP BY n.nspname
     HAVING count(*) = cardinality($1::text[])
      ORDER BY 1`,
    [CORE_TABLES],
  );
  return res.rows.map((r) => r.nsp);
}

/**
 * Return a warning when the search paths of the two logins find the Stratum
 * tables in different schemas, else null.
 */
export async function loginSchemaWarning(pool: pg.Pool, adminPool: pg.Pool): Promise<string | null> {
  const app = await schemaOfTable(pool);
  const admin = await schemaOfTable(adminPool);
  if (app === null || admin === null || app === admin) return null;
  const schemas = await stratumSchemas(pool);
  if (!schemas.includes(app) || !schemas.includes(admin)) return null;
  return (
    `The search path of the --database-url login finds the Stratum tables in "${app}", ` +
    `and the search path of the admin login in "${admin}"`
  );
}

/**
 * Return the schema of the Stratum tables: the schema that has all of
 * CORE_TABLES, or null when no schema has them. With more than one such
 * schema, `--schema` names it. Else the search path of `adminPool` finds it,
 * because the library runs on that login. Without an admin pool, the search
 * path of `pool` finds it.
 *
 * @throws Error - `--schema` names a schema without the tables, or the
 *   search path finds none of the schemas that have them.
 */
export async function findStratumSchema(
  pool: pg.Pool,
  flags: Record<string, string | boolean>,
  adminPool?: pg.Pool,
): Promise<string | null> {
  // Each name that the catalog lists is valid here: it reaches SQL only as a
  // parameter or through quoteIdent.
  const named = flags.schema;
  if (named !== undefined && (typeof named !== "string" || named === "")) {
    throw new Error("--schema needs a value: --schema <schema>");
  }
  const schemas = await stratumSchemas(pool);
  if (schemas.length === 0) return null;
  const found = schemas.join(", ");
  if (named !== undefined) {
    if (schemas.includes(named)) return named;
    throw new Error(`Schema "${named}" has no Stratum tables. They are in: ${found}.`);
  }
  if (schemas.length === 1) return schemas[0];
  const onPath = await schemaOfTable(adminPool ?? pool);
  if (onPath !== null && schemas.includes(onPath)) return onPath;
  throw new Error(`Stratum tables are in more than one schema: ${found}. Pass --schema <schema>.`);
}

/**
 * Return a pool on which the checks of @stratum-hq/lib find the Stratum
 * tables of `schema`: `pool` when its search path finds them, else a new pool
 * on `connectionString` with that schema as its search path. The caller ends
 * a new pool.
 */
export async function onStratumSchema(pool: pg.Pool, connectionString: string, schema: string | null): Promise<pg.Pool> {
  if (schema === null || (await schemaOfTable(pool)) === schema) return pool;
  // A space or a backslash in the value of an option needs a backslash.
  const value = quoteIdent(schema).replace(/[\\ ]/g, "\\$&");
  return new pg.Pool({ connectionString, max: 2, options: `-c search_path=${value}` });
}

/**
 * A function that reads or writes Stratum's tables across tenants. It runs
 * with the search path pinned to pg_catalog, and names those tables with
 * `schema`, the quoted schema of the tenants table.
 */
export type CrossTenantFn<T> = (client: pg.PoolClient, schema: string) => Promise<T>;

/** Runs a function across tenants on Stratum's tables. */
export type CrossTenantRunner = <T>(fn: CrossTenantFn<T>) => Promise<T>;

/**
 * Whether `pool`'s login reaches every row of the Stratum tables: a
 * superuser, a BYPASSRLS login, or a member (with INHERIT) of the role that
 * the stratum_control_plane policy on tenants names. With `controlRole`, only
 * that role counts.
 */
async function actsAsControlPlane(
  pool: pg.Pool,
  controlRole: string | undefined,
  schema: string,
): Promise<boolean> {
  const res = await pinnedQuery<{ ok: boolean }>(
    pool,
    `WITH ctl AS (
       SELECT r2::text AS role FROM pg_policies p, unnest(p.roles) r2
        WHERE p.schemaname = $2 AND p.tablename = 'tenants' AND p.policyname = 'stratum_control_plane'
     )
     SELECT r.rolsuper OR r.rolbypassrls OR EXISTS (
              SELECT 1 FROM ctl JOIN pg_roles c ON c.rolname = ctl.role
               WHERE ($1::text IS NULL OR ctl.role = $1::text)
                 AND pg_has_role(current_user, c.oid, 'USAGE')
            ) AS ok
       FROM pg_roles r WHERE r.rolname = current_user`,
    [controlRole ?? null, schema],
  );
  return res.rows[0]?.ok === true;
}

/**
 * Return how a command reads or writes Stratum's own tables across tenants:
 * on the admin login, which PostgreSQL admits by its role.
 *
 * @throws Error - The admin login is not a member of the control role.
 */
export async function crossTenantRunner(
  adminPool: pg.Pool,
  controlRole: string | undefined,
  stratumSchema: string | null = null,
): Promise<CrossTenantRunner> {
  if (!(await actsAsControlPlane(adminPool, controlRole, stratumSchema ?? "public"))) {
    throw new Error(
      "The admin login is not a member of the control role, so it cannot read Stratum's tables across tenants. " +
        "Set DATABASE_ADMIN_URL (or --admin-database-url) to a member of the control role. " +
        "See https://docs.stratum-hq.org/guides/hardening-roles/",
    );
  }
  return (fn) => inTransaction(adminPool, fn, stratumSchema);
}

/** Quote a SQL identifier (table, index or policy name) for use in generated SQL. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export interface TableInfo {
  table_name: string;
  has_tenant_id: boolean;
  rls_enabled: boolean;
  rls_forced: boolean;
  /** True when the table's policies restrict rows to the current tenant. */
  has_policy: boolean;
  /** The schema and the name of the table. `table_name` has the schema only outside public. */
  schema_name: string;
  relname: string;
  /**
   * Why the table's existing policies do not isolate it by tenant, or null.
   * When set, a new tenant_isolation policy would not fix the table: an
   * existing permissive policy has to be corrected or dropped by hand.
   */
  policy_issue?: string | null;
}

/**
 * Returns the application tables of `schemas` (default public) with their
 * isolation state. A table outside public has its schema in `table_name`.
 * Stratum's own tables are left out: Stratum manages their isolation, and some
 * of them have no `tenant_id` column by design. The list comes from
 * `@stratum-hq/lib`, so it follows the migrations that lib ships.
 *
 * With `only`, returns the state of that one table instead, in any schema and
 * under any name. `stratumSchema` is the schema of the Stratum functions that
 * a policy can call. It also holds the Stratum tables.
 */
export async function scanTables(
  pool: pg.Pool,
  controlRole?: string,
  only?: { schema: string; table: string },
  stratumSchema = "public",
  schemas: readonly string[] = ["public"],
): Promise<TableInfo[]> {
  // A policy counts only for what its expression does, not for its name.
  type Row = Omit<TableInfo, "has_policy" | "policy_issue"> & { control_role: string | null; policies: PolicyRow[] };
  const result = await pinnedQuery<Row>(pool, `
    SELECT
      CASE WHEN t.schemaname = 'public' THEN t.tablename::text ELSE t.schemaname || '.' || t.tablename END AS table_name,
      t.schemaname::text AS schema_name,
      t.tablename::text AS relname,
      -- The control role (see doctor checkRLSPolicies).
      COALESCE($2::text, NULLIF(current_setting('stratum.control_role', true), ''), (
        SELECT min(r::text) FROM pg_policies cp, unnest(cp.roles) r
         WHERE cp.schemaname = $6::text AND cp.tablename = 'tenants'
           AND cp.policyname = 'stratum_control_plane' AND r::text <> 'public'
      )) AS control_role,
      -- pg_attribute lists every column, also one that the login has no right on.
      EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = pc.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      ) AS has_tenant_id,
      COALESCE(pc.relrowsecurity, false) AS rls_enabled,
      COALESCE(pc.relforcerowsecurity, false) AS rls_forced,
      COALESCE((
        SELECT json_agg(json_build_object(
          'policyname', p.policyname,
          'permissive', p.permissive,
          'cmd', p.cmd,
          'qual', p.qual,
          'with_check', p.with_check,
          'roles', p.roles
        ))
        FROM pg_policies p
        WHERE p.tablename = t.tablename
          AND p.schemaname = t.schemaname
      ), '[]'::json) AS policies
    FROM pg_tables t
    JOIN pg_namespace pn ON pn.nspname = t.schemaname
    JOIN pg_class pc ON pc.relname = t.tablename AND pc.relnamespace = pn.oid
    WHERE ($3::text IS NOT NULL AND t.schemaname = $3 AND t.tablename = $4) OR ($3::text IS NULL
      AND t.schemaname = ANY($5::text[])
      -- stratum_security is the table that a 1.x schema also has.
      AND NOT ((t.tablename = ANY($1::text[]) OR t.tablename = 'stratum_security')
        -- The Stratum schema, and each other schema of a Stratum installation.
        AND (t.schemaname = $6::text OR (SELECT count(*) FROM pg_tables core
              WHERE core.schemaname = t.schemaname
                AND core.tablename IN ('tenants', 'config_entries', 'permission_policies', 'api_keys')) = 4))
      AND t.tablename NOT LIKE 'pg_%'
      -- The doubled backslash matters: this is a JS template literal, so a single
      -- backslash is swallowed and Postgres would see a bare underscore, which is
      -- the LIKE single-char wildcard and would exclude every table. Doubling it
      -- sends an escaped underscore so only literal-underscore names are skipped.
      AND t.tablename NOT LIKE '\\_%')
    ORDER BY table_name;
  `, [STRATUM_TABLES, controlRole ?? null, only?.schema ?? null, only?.table ?? null, schemas, stratumSchema]);

  return result.rows.map((row) => {
    const { policies, control_role, ...rest } = row;
    const verdict = evaluatePolicies(policies, stratumSchema, control_role ?? DEFAULT_CONTROL_ROLE);
    return { ...rest, has_policy: verdict.isolated, policy_issue: verdict.issue };
  });
}

/**
 * Report whether some schema has Stratum tables of 1.x: a table tenants with
 * the column ancestry_ltree, which 2.0 removes. Each login can read this.
 */
export async function has1xSchema(pool: pg.Pool): Promise<boolean> {
  const result = await pinnedQuery<{ found: boolean }>(pool, `
    SELECT EXISTS (
      SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relname = 'tenants' AND c.relkind IN ('r', 'p')
         AND a.attname = 'ancestry_ltree' AND NOT a.attisdropped
    ) AS found;
  `);
  return result.rows[0]?.found === true;
}

/** The message of `health`, `scan` and `doctor` on a 1.x schema. */
export const SCHEMA_1X_MESSAGE =
  "This release of the CLI does not check a 1.x database. " +
  "Run: npx @stratum-hq/cli@0.12 doctor --target 2.0\n" +
  "  Upgrade guide: https://docs.stratum-hq.org/guides/v2-migration/";

/**
 * Return the schemas whose tables `doctor`, `health` and `scan` check: the
 * search path of the login of `appPool`, public and the Stratum schema.
 */
export async function checkedSchemas(appPool: pg.Pool, stratumSchema: string): Promise<string[]> {
  const res = await appPool.query<{ schemas: string[] }>(
    "SELECT pg_catalog.current_schemas(false)::pg_catalog.text[] AS schemas",
  );
  const onPath = res.rows[0]?.schemas ?? [];
  return [...new Set([...onPath, "public", stratumSchema])].filter(
    (s) => !s.startsWith("pg_") && s !== "information_schema",
  );
}

export async function checkBypassRLS(pool: pg.Pool): Promise<boolean> {
  const result = await pinnedQuery(pool, `
    SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user;
  `);
  return result.rows[0]?.rolbypassrls === true;
}

export async function checkStratumTables(pool: pg.Pool, schema = "public"): Promise<boolean> {
  const result = await pinnedQuery(
    pool,
    "SELECT COUNT(*) AS cnt FROM pg_tables WHERE schemaname = $1 AND tablename = ANY ($2::text[])",
    [schema, CORE_TABLES],
  );
  return parseInt(result.rows[0].cnt, 10) === CORE_TABLES.length;
}
