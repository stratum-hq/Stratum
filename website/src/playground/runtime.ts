// The Playground runtime: the real @stratum-hq/lib on PGlite (PostgreSQL in
// WebAssembly). The page imports this module only after the visitor presses
// Start, so PGlite and the library load only then.
import { MIGRATIONS_1X, Stratum } from "@stratum-hq/lib";
import baseline from "../../../packages/lib/src/baseline.sql?raw";
import { createPglitePool, createRestrictedPool, type PglitePool } from "@stratum-hq/db-adapters/pglite";

export { ConfigLockedError, PermissionLockedError, StratumError } from "@stratum-hq/lib";
export { createPolicy, enableRLS, withTenantContext } from "@stratum-hq/db-adapters";

// migrate() in @stratum-hq/lib reads the schema files with node:fs, which a
// browser does not have. The build embeds the same files instead.
// Only the file names are used. The query keeps the build from reading a .sql file as JavaScript.
const MIGRATIONS = import.meta.glob("../../../packages/lib/src/migrations/*.sql", { query: "?raw" });

export interface PlaygroundRuntime {
  /** The library, connected as the PostgreSQL superuser. */
  stratum: Stratum;
  /** The superuser pool. Row-level security does not apply to it. */
  pool: PglitePool;
  /** The same database as the `stratum_app` role, so row-level security applies. */
  appPool: PglitePool;
  /** The number of migration names that the runtime recorded. */
  migrations: number;
  /** Delete every row and every table that a scenario created. */
  reset(): Promise<void>;
}

/**
 * Apply the schema of a new database, baseline.sql, in one transaction.
 *
 * It records in `_migrations` the same names as migrate() in @stratum-hq/lib,
 * so the database matches a server install.
 */
async function applySchema(pool: PglitePool, onStatus: (message: string) => void): Promise<number> {
  const names = [...MIGRATIONS_1X, ...Object.keys(MIGRATIONS).map((file) => file.slice(file.lastIndexOf("/") + 1))];
  onStatus("Applying the Stratum schema");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query("SELECT 1 FROM _migrations");
    if (rows.length === 0) {
      await client.query(baseline);
      for (const name of names) await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
    }
    await client.query("COMMIT");
    client.release();
  } catch (err) {
    client.release(err as Error);
    throw err;
  }
  return names.length;
}

/**
 * Start PostgreSQL in the browser, apply the library schema and connect the library.
 *
 * @param onStatus - Receives a progress message for each phase.
 */
export async function startPlayground(onStatus: (message: string) => void): Promise<PlaygroundRuntime> {
  onStatus("Starting PostgreSQL (PGlite)");
  const pool = await createPglitePool();
  const migrations = await applySchema(pool, onStatus);
  const appPool = await createRestrictedPool(pool);
  const stratum = new Stratum({ adminPool: pool, pool: appPool });
  await stratum.initialize();

  return {
    stratum,
    pool,
    appPool,
    migrations,
    async reset() {
      await pool.query(`
        DROP TABLE IF EXISTS findings;
        DO $$
        DECLARE tables text;
        BEGIN
          SELECT string_agg(format('%I', tablename), ', ') INTO tables
            FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_migrations';
          IF tables IS NOT NULL THEN
            EXECUTE 'TRUNCATE ' || tables || ' RESTART IDENTITY CASCADE';
          END IF;
        END $$;
      `);
    },
  };
}
