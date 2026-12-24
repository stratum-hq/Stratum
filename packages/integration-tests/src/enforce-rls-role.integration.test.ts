import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { Stratum, migrate, migrateAllSchemas } from "@stratum-hq/lib";
import { getPool, closePool, runMigrations, getAdminPool } from "./helpers/db.js";
import { ROLE_PREFIX, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * enforceRls checks the connecting role every time, not only while migration
 * 001 runs. The test connection (stratum_test) has BYPASSRLS, and the database
 * is already migrated, so no migration would run the check again.
 */

const APP_ROLE = "stratum_enforce_rls_test";
const BYPASS_ROLE = "stratum_enforce_rls_bypass";
const URL = process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

let appPool: pg.Pool;

beforeAll(async () => {
  await runMigrations();
  const admin = getPool();
  await admin.query(`DO $$ BEGIN
    CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  await admin.query(`DO $$ BEGIN
    CREATE ROLE ${BYPASS_ROLE} LOGIN PASSWORD '${BYPASS_ROLE}' NOSUPERUSER BYPASSRLS;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  // The connection starts with the role. A query in a "connect" handler runs
  // while pg-pool sends the first query of the caller, which pg deprecates.
  appPool = new pg.Pool({ connectionString: URL, max: 1, options: `-c role=${APP_ROLE}` });
});

afterAll(async () => {
  await appPool.end();
  await getPool().query(`DROP ROLE IF EXISTS ${BYPASS_ROLE}`);
  await closePool();
});

describe("enforceRls on an already-migrated database", () => {
  it("initialize() with autoMigrate refuses an application login with BYPASSRLS", async () => {
    const url = new globalThis.URL(URL);
    url.username = BYPASS_ROLE;
    url.password = BYPASS_ROLE;
    const bypass = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      // The superuser is the admin login here: it owns the objects that autoMigrate changes.
      const stratum = new Stratum({ pool: bypass, adminPool: getPool(), logger: quiet, autoMigrate: true, enforceRls: true });
      await expect(stratum.initialize()).rejects.toThrow(/has BYPASSRLS/);
    } finally {
      await bypass.end();
    }
  });

  it("initialize() without autoMigrate refuses a role with BYPASSRLS", async () => {
    const stratum = new Stratum({ pool: getPool(), adminPool: getAdminPool(), logger: quiet, enforceRls: true });
    await expect(stratum.initialize()).rejects.toThrow(/BYPASSRLS/);
  });

  it("migrate() and migrateAllSchemas() refuse a role with BYPASSRLS", async () => {
    await expect(migrate({ pool: getPool(), enforceRls: true })).rejects.toThrow(/BYPASSRLS/);
    await expect(migrateAllSchemas({ pool: getPool(), enforceRls: true })).rejects.toThrow(/BYPASSRLS/);
  });

  it("initialize() accepts a role without BYPASSRLS", async () => {
    const stratum = new Stratum({ pool: appPool, adminPool: getAdminPool(), logger: quiet, enforceRls: true });
    await expect(stratum.initialize()).resolves.toBeUndefined();
  });

  it("initialize() without enforceRls does not check the role", async () => {
    const stratum = new Stratum({ pool: getPool(), adminPool: getAdminPool(), logger: quiet });
    await expect(stratum.initialize()).resolves.toBeUndefined();
  });
});

describe("enforceRls with autoMigrate where the control-role policies are not applied", () => {
  const DB = scratchDatabase("enforce_rls_no_policies");
  const BYPASS = `${ROLE_PREFIX}enforce_bypass`;
  const LIMITED = `${ROLE_PREFIX}enforce_limited`;
  let admin: pg.Pool;

  const controlPolicies = async (): Promise<number> =>
    (await admin.query("SELECT 1 FROM pg_policies WHERE policyname = 'stratum_control_plane'")).rows.length;

  async function initialize(login: string): Promise<void> {
    const pool = new pg.Pool({ connectionString: urlFor({ user: login, password: login, database: DB }), max: 1 });
    try {
      await new Stratum({ pool, adminPool: admin, logger: quiet, autoMigrate: true, enforceRls: true }).initialize();
    } finally {
      await pool.end();
    }
  }

  beforeAll(async () => {
    const su = getPool();
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const [role, attribute] of [[BYPASS, "BYPASSRLS"], [LIMITED, "NOBYPASSRLS"]]) {
      await su.query(`DROP ROLE IF EXISTS "${role}"`);
      await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${role}' NOSUPERUSER ${attribute}`);
    }
    await su.query(`CREATE DATABASE "${DB}"`);
    admin = new pg.Pool({ connectionString: urlFor({ database: DB }), max: 2 });
    await migrate({ pool: admin });
    const { rows } = await admin.query<{ tablename: string }>(
      "SELECT tablename FROM pg_policies WHERE policyname = 'stratum_control_plane'",
    );
    for (const row of rows) await admin.query(`DROP POLICY stratum_control_plane ON "${row.tablename}"`);
  });

  afterAll(async () => {
    await admin.end();
    const su = getPool();
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const role of [BYPASS, LIMITED]) await su.query(`DROP ROLE IF EXISTS "${role}"`);
  });

  it("refuses an application login with BYPASSRLS", async () => {
    await expect(initialize(BYPASS)).rejects.toThrow(/has BYPASSRLS/);
    expect(await controlPolicies()).toBe(0);
  });

  it("starts with an application login without BYPASSRLS", async () => {
    await expect(initialize(LIMITED)).resolves.toBeUndefined();
    expect(await controlPolicies()).toBe(0);
  });
});
