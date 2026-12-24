import pg from "pg";

const { Pool } = pg;

let pool: pg.Pool | null = null;
let adminPool: pg.Pool | null = null;

// Note: pg.Pool has no built-in queue depth limit. Under heavy load, excess
// requests queue in memory until connectionTimeoutMillis elapses. Keep
// connectionTimeoutMillis short so queued requests fail fast rather than
// accumulating and exhausting the event loop.
function createPool(connectionString: string): pg.Pool {
  return new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000,
    allowExitOnIdle: true,
  });
}

/** The application login's pool, from DATABASE_URL. */
export function getPool(): pg.Pool {
  if (!pool) {
    pool = createPool(
      process.env.DATABASE_URL ||
        "postgres://stratum_app:stratum_dev@localhost:5432/stratum",
    );
  }
  return pool;
}

/** DATABASE_ADMIN_URL is missing or empty. The message is one line and holds no URL. */
export class MissingAdminUrlError extends Error {
  constructor() {
    super("[stratum] DATABASE_ADMIN_URL is required since 2.0: the URL of a login that is a member of the control role.");
    this.name = "MissingAdminUrlError";
  }
}

/**
 * The admin login's pool, from DATABASE_ADMIN_URL. The admin login is a member
 * of the control role of @stratum-hq/lib: the library, the migrations and the
 * isolation service run on it.
 *
 * @throws MissingAdminUrlError - The variable is missing or empty.
 */
export function getAdminPool(): pg.Pool {
  const url = process.env.DATABASE_ADMIN_URL?.trim();
  if (!url) throw new MissingAdminUrlError();
  if (!adminPool) adminPool = createPool(url);
  return adminPool;
}

export async function closePool(): Promise<void> {
  if (adminPool) {
    await adminPool.end();
    adminPool = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}
