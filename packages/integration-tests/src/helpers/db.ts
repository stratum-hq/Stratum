import pg from "pg";
import { APP_READ_TABLES, migrate } from "@stratum-hq/lib";

const TEST_DATABASE_URL =
  process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";

let pool: pg.Pool | null = null;

/**
 * The suites pass Stratum two logins, neither a superuser nor BYPASSRLS:
 *
 * - getAdminPool(): the admin login, which reaches the Stratum tables only as a
 *   member of the control role. Every library call then proves that the control
 *   role is enough.
 * - getAppPool(): the application login, which row-level security limits and
 *   which may only read the read-list tables.
 *
 * getPool() stays the superuser connection the suites use for fixtures and
 * assertions. The logins are `<STRATUM_IT_ROLE_PREFIX>lib_admin` and
 * `..._lib_app` (default prefix stratum_it_). runMigrations() creates them.
 * Roles are cluster-wide; drop them after the run.
 */
const PREFIX = process.env.STRATUM_IT_ROLE_PREFIX || "stratum_it_";
const ADMIN = { role: `${PREFIX}lib_admin`, password: "lib_admin_pw" };
const APP = { role: `${PREFIX}lib_app`, password: "lib_app_pw" };
let adminPool: pg.Pool | null = null;
let appPool: pg.Pool | null = null;
let rolesReady = false;

function loginUrl(login: { role: string; password: string }): string {
  const u = new URL(TEST_DATABASE_URL);
  u.username = login.role;
  u.password = login.password;
  return u.toString();
}

function loginPool(login: { role: string; password: string }): pg.Pool {
  if (!rolesReady) throw new Error("call runMigrations() before getAdminPool() or getAppPool()");
  return new pg.Pool({ connectionString: loginUrl(login), max: 5, idleTimeoutMillis: 5000 });
}

export function getAdminPool(): pg.Pool {
  adminPool ??= loginPool(ADMIN);
  return adminPool;
}

export function getAppPool(): pg.Pool {
  appPool ??= loginPool(APP);
  return appPool;
}

/**
 * Points the environment of the control plane at the two logins. Call it after
 * runMigrations() and before buildApp(). Call the returned function to restore
 * the environment.
 */
export function useControlPlaneLogins(): () => void {
  const saved = { DATABASE_URL: process.env.DATABASE_URL, DATABASE_ADMIN_URL: process.env.DATABASE_ADMIN_URL };
  process.env.DATABASE_URL = loginUrl(APP);
  process.env.DATABASE_ADMIN_URL = loginUrl(ADMIN);
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Creates a login that is neither a superuser nor BYPASSRLS. */
async function createLogin(p: pg.Pool, login: { role: string; password: string }, attributes = ""): Promise<void> {
  await p.query(`DO $$ BEGIN
    CREATE ROLE "${login.role}" LOGIN PASSWORD '${login.password}' NOSUPERUSER NOBYPASSRLS ${attributes};
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
}

/** Creates the two logins, and gives each its share of the role model. */
async function prepareRoles(p: pg.Pool): Promise<void> {
  const db = new URL(TEST_DATABASE_URL).pathname.slice(1);
  const control = await p.query<{ role: string }>(
    `SELECT DISTINCT r::text AS role FROM pg_policies p, unnest(p.roles) r
      WHERE p.policyname = 'stratum_control_plane'`,
  );
  if (control.rows.length !== 1) {
    throw new Error("the integration tests need exactly one control role");
  }
  await createLogin(p, ADMIN, "CREATEDB");
  await p.query(`GRANT "${control.rows[0].role}" TO "${ADMIN.role}" WITH INHERIT TRUE, SET TRUE`);
  // Schema-per-tenant isolation creates schemas in this database.
  await p.query(`GRANT CREATE ON DATABASE "${db}" TO "${ADMIN.role}"`);
  await createLogin(p, APP);
  await p.query(`GRANT SELECT ON ${APP_READ_TABLES.join(", ")} TO "${APP.role}"`);
  rolesReady = true;
}

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: TEST_DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 5000,
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (adminPool) {
    await adminPool.end();
    adminPool = null;
  }
  if (appPool) {
    await appPool.end();
    appPool = null;
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/**
 * Bring the test database to the newest schema, with migrate() of the workspace
 * library, and create the admin and application logins.
 */
export async function runMigrations(): Promise<void> {
  const p = getPool();
  await migrate({ pool: p });
  if (!rolesReady) await prepareRoles(p);
}

/**
 * Clean all test data (delete from all application tables).
 * Preserves schema and _migrations table.
 *
 * Uses DELETE instead of TRUNCATE to avoid deadlocks. TRUNCATE takes
 * AccessExclusiveLock on every referenced table (including via CASCADE),
 * which deadlocks when concurrent test suites hold read locks. DELETE
 * takes row-level locks only, eliminating the deadlock window.
 *
 * Tables are deleted in reverse-dependency order (children before parents)
 * to respect foreign key constraints without needing CASCADE.
 */
export async function cleanTestData(): Promise<void> {
  const p = getPool();
  // Delete in reverse-dependency order: leaf tables first, then parents.
  // This avoids FK violations without CASCADE (which would require TRUNCATE).
  const tables = [
    "dlq_events",
    "webhook_deliveries",
    "webhooks",
    "abac_policies",
    "permission_policies",
    "config_entries",
    "consent_records",
    "usage_events",
    "audit_logs",
    "api_key_roles",
    "api_keys",
    "roles",
    "tenant_domains",
    // tenants.region_id REFERENCES regions(id) (RESTRICT), so tenants (the
    // child) must be deleted before regions (the parent). Any test that assigns
    // a region via migrateRegion would otherwise leave an undeletable region.
    "tenants",
    "regions",
  ];
  for (const table of tables) {
    await p.query(`DELETE FROM "${table}" WHERE 1=1`).catch(() => {
      // Table may not exist yet
    });
  }
}
