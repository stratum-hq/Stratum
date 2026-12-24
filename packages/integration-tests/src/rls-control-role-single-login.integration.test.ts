import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { bootstrapRolesSql, migrate, Stratum, type StratumLogger } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * An install with one login that has CREATEROLE (as on many managed
 * PostgreSQL services) as the admin login, and an application login. migrate()
 * makes a login a member of the control role only with the opt-in, because a
 * member passes every Stratum policy.
 */

const DB = scratchDatabase("single_login");
const LOGIN = `${ROLE_PREFIX}single_login`;
const CONTROL = `${ROLE_PREFIX}single_control`;
const APP = `${ROLE_PREFIX}single_app`;
const PASSWORD = "single_pw";
// Overrides a stratum.control_role that PGOPTIONS may set for the whole run.
const CONTROL_OPTION = `-c stratum.control_role=${CONTROL}`;

const A = "00000000-0000-0000-0000-0000000000a1";
const B = "00000000-0000-0000-0000-0000000000b1";

let su: pg.Client;
let suDb: pg.Pool;
let pool: pg.Pool;
let appPool: pg.Pool;

function capture(): StratumLogger & { warnings: string[] } {
  const warnings: string[] = [];
  return { warnings, info() {}, error() {}, warn: (msg: string) => warnings.push(msg) };
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
  await dropTestRole(su, LOGIN);
  await dropTestRole(su, APP);
  await dropTestRole(su, CONTROL);
  await su.query(`CREATE ROLE "${LOGIN}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE`);
  await su.query(`CREATE ROLE "${APP}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await su.query(`CREATE DATABASE "${DB}" OWNER "${LOGIN}"`);
  // Its own control role name, so that this file never touches a shared role.
  await su.query(`ALTER DATABASE "${DB}" SET stratum.control_role = '${CONTROL}'`);
  suDb = new pg.Pool({ connectionString: urlFor({ database: DB }), max: 2, options: CONTROL_OPTION });
  pool = new pg.Pool({
    connectionString: urlFor({ user: LOGIN, password: PASSWORD, database: DB }),
    max: 3,
    options: CONTROL_OPTION,
  });
  appPool = new pg.Pool({
    connectionString: urlFor({ user: APP, password: PASSWORD, database: DB }),
    max: 3,
    options: CONTROL_OPTION,
  });
}, 120_000);

afterAll(async () => {
  await appPool?.end();
  await pool?.end();
  await suDb?.end();
  await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
  await dropTestRole(su, APP);
  await dropTestRole(su, LOGIN);
  await dropTestRole(su, CONTROL);
  await su.end();
});

async function asTenant<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await appPool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

describe("a new database for a login with CREATEROLE", () => {
  const isMember = async (): Promise<boolean> => {
    const res = await suDb.query(
      `SELECT EXISTS (SELECT 1 FROM pg_roles c WHERE c.rolname = $2 AND pg_has_role($1, c.oid, 'MEMBER')) AS member`,
      [LOGIN, CONTROL],
    );
    return res.rows[0].member;
  };

  it("does not make the login a member of the control role without the opt-in", async () => {
    await expect(new Stratum({ pool, autoMigrate: true, logger: capture() }).initialize()).rejects.toThrow(
      CONTROL,
    );
    expect(await isMember()).toBe(false);
    expect((await suDb.query("SELECT to_regclass('tenants') IS NULL AS absent")).rows[0].absent).toBe(true);
  });

  it("limits the application login to the current tenant's rows", async () => {
    await migrate({ pool, applyControlRole: true });
    await pool.query(bootstrapRolesSql({ adminRole: LOGIN, appRole: APP, controlRole: CONTROL }));
    await pool.query(
      `INSERT INTO tenants (id, name, slug, ancestry_path, depth) VALUES
         ($1, 'A', 'single_a', '/', 0), ($2, 'B', 'single_b', '/', 0)`,
      [A, B],
    );
    await pool.query(
      `INSERT INTO config_entries (tenant_id, source_tenant_id, key, value)
         VALUES ($1, $1, 'plan', '"a"'), ($2, $2, 'plan', '"b"')`,
      [A, B],
    );

    const tenants = await asTenant(A, (c) => c.query("SELECT id FROM tenants ORDER BY id"));
    expect(tenants.rows).toEqual([{ id: A }]);
    const config = await asTenant(B, (c) => c.query("SELECT tenant_id FROM config_entries"));
    expect(config.rows).toEqual([{ tenant_id: B }]);
  });

  it("keeps the library working with the two logins", async () => {
    const stratum = new Stratum({ pool: appPool, adminPool: pool, logger: capture() });
    const child = await stratum.createTenant({ name: "A child", slug: "single_a_child", parent_id: A });
    expect((await stratum.getAncestors(child.id)).map((t) => t.id)).toEqual([A]);
  });
});

describe("a pool login that is a member of the control role", () => {
  beforeAll(async () => {
    // A DBA grants the control role to the application login by mistake, and
    // the application uses that login alone.
    await suDb.query(`GRANT "${CONTROL}" TO "${APP}"`);
  });

  it("makes initialize() warn in single-pool mode", async () => {
    const logger = capture();
    await new Stratum({ pool: appPool, logger }).initialize();
    expect(logger.warnings.join("\n")).toMatch(/member of the control role/);
  });

  it("makes initialize() throw with enforceRls", async () => {
    await expect(new Stratum({ pool: appPool, enforceRls: true, logger: capture() }).initialize()).rejects.toThrow(
      /member of the control role/,
    );
  });
});
