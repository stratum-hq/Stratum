import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { assertRoleName, isSuperuser, migrationSql, setApplyControlRole, setControlRole } from "./migration-sql.js";
import { defaultLogger } from "./logger.js";
import { quoteIdentifier } from "./pinned-query.js";

export interface MigrateOptions {
  pool: pg.Pool;
  /** When true, SET stratum.enforce_rls = 'on' before running migrations (hard-fail on BYPASSRLS). */
  enforceRls?: boolean;
  /**
   * The name of the NOLOGIN control role that migration 032 creates and names
   * in its policies. Default: the stratum.control_role setting of the session
   * (for example from ALTER DATABASE ... SET), then the role the database
   * already uses, then `stratum_control`. Roles are cluster-wide, so set it
   * when several databases on one server need separate control roles.
   */
  controlRole?: string;
  /**
   * Lets migration 032 create the control role and grant it to the login of
   * `pool`, then apply it. Set it only when `pool` is the library's admin
   * login (the login behind adminPool), never the application's: a member
   * of the control role passes every Stratum policy. Stratum's autoMigrate
   * sets it when it runs on adminPool. Without it, 032 applies the control
   * role only when that grants nothing new (a superuser, or a login that is
   * already a member), and otherwise warns with the SQL to run.
   */
  applyControlRole?: boolean;
}

/** Serializes concurrent migrate() calls; held until the transaction ends. */
const LOCK_SQL = "SELECT pg_catalog.pg_advisory_xact_lock(8675309::pg_catalog.int8)";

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
 * 999 and an underscore, and a table `tenants` without the column
 * `ancestry_ltree`, which the 2.0 migration removes. A name alone is not
 * sufficient, because an application can keep its own names in the table.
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
  const tenants = await db.query<{ removed: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = c.oid AND a.attname = 'ancestry_ltree' AND NOT a.attisdropped) AS removed
       FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass($1) AND c.relkind IN ('r', 'p')`,
    [`${quoteIdentifier(schema)}.tenants`],
  );
  return tenants.rows[0]?.removed ? name : undefined;
}

/**
 * Report whether a schema is on 2.0: `_migrations` has a 2.0 migration name,
 * and the table `tenants` has no column `ancestry_ltree`.
 *
 * @param db - A pool, or the client of an open transaction.
 * @param schema - The schema name, without quotes.
 * @returns `false` when the schema, its `_migrations` table or its `tenants` table does not exist.
 */
export async function is20Schema(db: pg.Pool | pg.ClientBase, schema: string): Promise<boolean> {
  return (await find20Migration(db, schema)) !== undefined;
}

/** Logs the one line that says why a schema gets no 1.x migration. */
export function log20Schema(schema: string, migration: string): void {
  defaultLogger.warn("no migration runs on a schema that has a 2.0 migration", { schema, migration });
}

export async function migrate(options: MigrateOptions): Promise<void> {
  const { pool, enforceRls, controlRole, applyControlRole } = options;
  if (controlRole !== undefined) assertRoleName(controlRole, "control role");

  if (enforceRls) {
    await assertRoleSubjectToRls(pool);
  }

  // The migrations create their objects in the first schema of the search
  // path; the tracking table lives there too, named with that schema.
  const current = await pool.query<{ schema: string | null }>("SELECT pg_catalog.current_schema() AS schema");
  const schema = current.rows[0]?.schema;
  if (!schema) {
    throw new Error("[stratum] migrate: no schema on the search path of the migrating login to create the Stratum tables in");
  }
  const migrationsTable = `${quoteIdentifier(schema)}._migrations`;

  // Create migrations tracking table, under the migration lock: concurrent
  // CREATE TABLE IF NOT EXISTS statements can fail with a unique violation.
  const setup = await pool.connect();
  try {
    await setup.query("BEGIN");
    await setup.query(LOCK_SQL);
    // Before CREATE TABLE, which needs CREATE on the schema even when the table
    // exists. A login without it must not get an error from a 2.0 schema.
    const found = await find20Migration(setup, schema);
    if (found) {
      await setup.query("COMMIT");
      log20Schema(schema, found);
      return;
    }
    await setup.query(`
      CREATE TABLE IF NOT EXISTS ${migrationsTable} (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await setup.query("COMMIT");
  } catch (err) {
    try { await setup.query("ROLLBACK"); } catch { /* ignore rollback failure */ }
    throw err;
  } finally {
    setup.release();
  }

  // Get migration files
  const migrationsDir = path.resolve(__dirname, "migrations");
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(
      `Migration files not found at ${migrationsDir}. Ensure the package was built with 'npm run build'.`,
    );
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  // Migrations 029 and 031 created helper functions with `SET app.*` clauses,
  // which PostgreSQL accepts only from a superuser (or a role granted SET on
  // the parameter). For any other migrating role, migrationSql() drops those
  // clause lines from these two files only; migration 032 then re-creates
  // both functions without them when it applies the control role. Until it
  // does, they see only what their caller sees, which can only narrow what
  // they return. See migration-sql.ts.
  const superuser = await isSuperuser(pool);

  for (const file of files) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Acquire advisory lock to prevent concurrent migrations
      await client.query(LOCK_SQL);

      // The lock is free between two files, so a 2.0 migration can arrive there.
      const found = await find20Migration(client, schema);
      if (found) {
        await client.query("COMMIT");
        log20Schema(schema, found);
        return;
      }

      // Re-check if already applied (after lock, to prevent TOCTOU race)
      const { rows } = await client.query(
        `SELECT 1 FROM ${migrationsTable} WHERE name = $1`,
        [file],
      );
      if (rows.length > 0) {
        await client.query("COMMIT");
        continue;
      }

      // Set RLS enforcement mode if requested
      if (enforceRls) {
        await client.query("SET LOCAL stratum.enforce_rls = 'on'");
      }
      await setControlRole(client, controlRole);
      await setApplyControlRole(client, applyControlRole);

      const sql = migrationSql(file, fs.readFileSync(path.join(migrationsDir, file), "utf-8"), superuser);
      await client.query(sql);
      await client.query(`INSERT INTO ${migrationsTable} (name) VALUES ($1)`, [file]);
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* ignore rollback failure */ }
      throw err;
    } finally {
      client.release();
    }
  }
}
