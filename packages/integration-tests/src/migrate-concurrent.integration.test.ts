import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATIONS_1X, migrate, Stratum } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/** Several replicas with autoMigrate can start against the same empty database. */

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../lib/src/migrations");
const CONCURRENT_DB = scratchDatabase("migrate_concurrent");
const RETRY_DB = scratchDatabase("migrate_retry");
const RETRY_APP = `${ROLE_PREFIX}migrate_retry_app`;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

let su: pg.Client;

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  for (const db of [CONCURRENT_DB, RETRY_DB]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
});

afterAll(async () => {
  for (const db of [CONCURRENT_DB, RETRY_DB]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
  await dropTestRole(su, RETRY_APP);
  await su.end();
});

describe("migrations on an empty database", () => {
  it("lets several concurrent migrate() calls succeed", async () => {
    await su.query(`CREATE DATABASE "${CONCURRENT_DB}"`);
    const pools = Array.from(
      { length: 6 },
      () => new pg.Pool({ connectionString: urlFor({ database: CONCURRENT_DB }), max: 1 }),
    );
    try {
      // Open every connection first, so the calls start at the same moment.
      await Promise.all(pools.map((pool) => pool.query("SELECT 1")));
      const results = await Promise.allSettled(pools.map((pool) => migrate({ pool })));
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);

      const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
      const { rows } = await pools[0].query<{ name: string }>("SELECT name FROM _migrations ORDER BY name");
      expect(rows.map((r) => r.name)).toEqual([...MIGRATIONS_1X, ...files]);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });

  it("lets initialize() run again after it failed", async () => {
    const pool = new pg.Pool({ connectionString: urlFor({ database: RETRY_DB }), max: 1 });
    // autoMigrate requires an application login that is not the admin login.
    await dropTestRole(su, RETRY_APP);
    await su.query(`CREATE ROLE "${RETRY_APP}" LOGIN PASSWORD '${RETRY_APP}' NOSUPERUSER NOBYPASSRLS`);
    const appPool = new pg.Pool({
      connectionString: urlFor({ user: RETRY_APP, password: RETRY_APP, database: RETRY_DB }),
      max: 1,
    });
    try {
      const stratum = new Stratum({ pool: appPool, adminPool: pool, logger: quiet, autoMigrate: true });
      // The database does not exist yet.
      await expect(stratum.initialize()).rejects.toMatchObject({ code: "3D000" });
      await su.query(`CREATE DATABASE "${RETRY_DB}"`);
      await stratum.initialize();
      expect((await stratum.createTenant({ name: "Acme", slug: "acme" })).slug).toBe("acme");
    } finally {
      await appPool.end();
      await pool.end();
    }
  });
});
