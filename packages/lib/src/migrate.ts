import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { assertRoleName, setApplyControlRole, setControlRole } from "./migration-sql.js";
import { MIGRATIONS_1X, SCHEMA_20_MIGRATION } from "./migration-names.js";
import { assertPreconditions20, assertReadsMigrations, assertServerVersion, dependentsRefusal } from "./preconditions.js";
import { defaultLogger } from "./logger.js";
import { quoteIdentifier } from "./pinned-query.js";

export interface MigrateOptions {
  pool: pg.Pool;
  /** When true, refuse a login of `pool` that has BYPASSRLS. */
  enforceRls?: boolean;
  /**
   * The name of the NOLOGIN control role that a new database gets and that the
   * policies name. A 1.x database keeps the role that it has. Default: the stratum.control_role setting of the session
   * (for example from ALTER DATABASE ... SET), then the role the database
   * already uses, then `stratum_control`. Roles are cluster-wide, so set it
   * when several databases on one server need separate control roles.
   */
  controlRole?: string;
  /**
   * Lets migrate() create the control role in a new database, grant it to the
   * login of `pool` and apply it. Set it only when `pool` is the library's
   * admin login (the login behind adminPool), never the application's: a
   * member of the control role passes every Stratum policy. Stratum's
   * autoMigrate sets it when it runs on adminPool. Without it, a new database
   * gets its schema only when that grants nothing new (a superuser, or a
   * login that is already a member), and otherwise migrate() throws with the
   * SQL to run.
   */
  applyControlRole?: boolean;
}

/**
 * Serializes concurrent migrate() and migrateAllSchemas() transactions; held
 * until the transaction ends. The preconditions read the policies of every
 * schema, which a parallel migration would change under them.
 */
export const LOCK_SQL = "SELECT pg_catalog.pg_advisory_xact_lock(8675309::pg_catalog.int8)";

/**
 * Throws when the connecting role has BYPASSRLS, so row-level security would
 * not apply to it. Used by every enforceRls entry point, so the check does not
 * depend on migration 001 running.
 */
export async function assertRoleSubjectToRls(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ role: string; bypass: boolean }>(
    "SELECT current_user AS role, rolbypassrls AS bypass FROM pg_catalog.pg_roles WHERE rolname = current_user",
  );
  if (rows[0]?.bypass) {
    throw new Error(
      `SECURITY: Application role "${rows[0].role}" has BYPASSRLS privilege. ` +
        "Connect as a dedicated role without BYPASSRLS, or turn enforceRls off for development.",
    );
  }
}

/** The names of the 2.x migrations. Another form is a name of the application. */
const MIGRATION_20_NAME = /^[1-9]\d{2}_/;

/**
 * Return the 2.0 migration name that shows that a schema is on 2.0. Such a
 * schema has a name in `_migrations` that starts with three digits from 100 to
 * 999 and an underscore, and a table `tenants` with the column `ancestry_path`
 * and without the column `ancestry_ltree`, which the 2.0 migration removes. A
 * name alone is not sufficient, because an application can keep its own names
 * in the table, and can own a table `tenants`.
 *
 * @param db - A pool, or the client of an open transaction.
 * @param schema - The schema name, without quotes.
 * @returns The first such name, or `undefined` for a schema that is not on 2.0.
 */
export async function find20Migration(db: pg.Pool | pg.ClientBase, schema: string): Promise<string | undefined> {
  const table = `${quoteIdentifier(schema)}._migrations`;
  const exists = await db.query<{ found: boolean }>("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found", [table]);
  if (!exists.rows[0]?.found) return undefined;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM ${table} ORDER BY name`);
  const name = rows.find((row) => MIGRATION_20_NAME.test(row.name))?.name;
  if (name === undefined) return undefined;
  // The search path can name the schema, so each operator names pg_catalog.
  const tenants = await db.query<{ removed: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                     WHERE a.attrelid OPERATOR(pg_catalog.=) c.oid
                       AND a.attname OPERATOR(pg_catalog.=) 'ancestry_path' AND NOT a.attisdropped)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid OPERATOR(pg_catalog.=) c.oid
                           AND a.attname OPERATOR(pg_catalog.=) 'ancestry_ltree' AND NOT a.attisdropped) AS removed
       FROM pg_catalog.pg_class c
      WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1)::pg_catalog.oid
        AND (c.relkind OPERATOR(pg_catalog.=) 'r' OR c.relkind OPERATOR(pg_catalog.=) 'p')`,
    [`${quoteIdentifier(schema)}.tenants`],
  );
  return tenants.rows[0]?.removed ? name : undefined;
}

/**
 * Report whether a schema is on 2.0: `_migrations` has a 2.0 migration name,
 * and the table `tenants` has the column `ancestry_path` and no column `ancestry_ltree`.
 *
 * @param db - A pool, or the client of an open transaction.
 * @param schema - The schema name, without quotes.
 * @returns `false` when the schema, its `_migrations` table or its `tenants` table does not exist.
 */
export async function is20Schema(db: pg.Pool | pg.ClientBase, schema: string): Promise<boolean> {
  return (await find20Migration(db, schema)) !== undefined;
}

export async function migrate(options: MigrateOptions): Promise<void> {
  const { pool, enforceRls, controlRole } = options;
  if (controlRole !== undefined) assertRoleName(controlRole, "control role");

  if (enforceRls) {
    await assertRoleSubjectToRls(pool);
  }

  const client = await pool.connect();
  let upgraded: string | undefined;
  try {
    await client.query("BEGIN");
    await client.query(LOCK_SQL);
    // The Stratum objects are in the first schema of the search path.
    const current = await client.query<{ schema: string | null }>("SELECT pg_catalog.current_schema() AS schema");
    const schema = current.rows[0]?.schema;
    if (!schema) {
      throw new Error("[stratum] migrate: no schema on the search path of the migrating login to create the Stratum tables in");
    }
    if (await migrateSchema(client, schema, options)) upgraded = schema;
    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* ignore rollback failure */ }
    throw err;
  } finally {
    client.release();
  }
  if (upgraded !== undefined) logExtensionsUnused(upgraded);
}

/** Logs, after the 2.0 migration of a schema, that the extensions of 1.x are free. */
export function logExtensionsUnused(schema: string): void {
  defaultLogger.warn(
    "Stratum no longer uses the extensions ltree and uuid-ossp. It does not drop them, and other objects can use them.",
    { schema },
  );
}

/** Return the names of the 2.x migration files, or throw when the build did not copy them. */
function migrationFiles(): string[] {
  const directory = path.resolve(__dirname, "migrations");
  if (!fs.existsSync(directory)) {
    throw new Error(`Migration files not found at ${directory}. Ensure the package was built with 'npm run build'.`);
  }
  return fs.readdirSync(directory).filter((f) => f.endsWith(".sql")).sort();
}

/** Return the SQL of a file of this package, or throw when the build did not copy it. */
function packageSql(...file: string[]): string {
  const location = path.resolve(__dirname, ...file);
  if (!fs.existsSync(location)) {
    throw new Error(`Migration file not found at ${location}. Ensure the package was built with 'npm run build'.`);
  }
  return fs.readFileSync(location, "utf-8");
}

/**
 * Bring one schema to the newest 2.x schema, in the open transaction of
 * `client`. A schema without the table tenants gets baseline.sql. A 1.x schema
 * gets the preconditions and the 2.0 migration. A schema on 2.0 gets the later
 * 2.x migrations that it does not have.
 *
 * The caller holds the migration lock and rolls back when this function throws.
 * It sets the search path of the transaction to `schema`.
 *
 * @returns `true` when the schema went from 1.x to 2.0.
 */
export async function migrateSchema(
  client: pg.ClientBase,
  schema: string,
  options: Pick<MigrateOptions, "controlRole" | "applyControlRole">,
): Promise<boolean> {
  const quoted = quoteIdentifier(schema);
  const table = `${quoted}._migrations`;
  // pg_catalog is searched first when the path does not name it. No other
  // schema can supply an object to the SQL files.
  await client.query(`SET LOCAL search_path = ${quoted}, pg_temp`);
  await assertServerVersion(client);

  const files = migrationFiles();
  const record = async (name: string): Promise<void> => {
    // A table _migrations of the application can lack a unique name, so no ON CONFLICT.
    await client.query(
      `INSERT INTO ${table} (name) SELECT $1::text WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE name = $1::text)`,
      [name],
    );
  };

  await assertReadsMigrations(client, schema, options.controlRole);
  const on20 = (await find20Migration(client, schema)) !== undefined;
  if (!on20) {
    const tenants = await client.query<{ found: boolean }>("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found", [
      `${quoted}.tenants`,
    ]);
    if (!tenants.rows[0]?.found) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await setControlRole(client, options.controlRole);
      await setApplyControlRole(client, options.applyControlRole);
      await client.query(packageSql("baseline.sql"));
      for (const name of [...MIGRATIONS_1X, ...files]) await record(name);
      return false;
    }
    await assertPreconditions20(client, schema, options.controlRole);
  }

  const { rows } = await client.query<{ name: string }>(`SELECT name FROM ${table}`);
  const applied = new Set(rows.map((r) => r.name));
  for (const file of files) {
    // A schema on 2.0 never runs the 1.x to 2.0 step again.
    if (applied.has(file) || (on20 && file === SCHEMA_20_MIGRATION)) continue;
    try {
      await client.query(packageSql("migrations", file));
    } catch (err) {
      throw file === SCHEMA_20_MIGRATION ? dependentsRefusal(err) : err;
    }
    await record(file);
  }
  return !on20;
}
