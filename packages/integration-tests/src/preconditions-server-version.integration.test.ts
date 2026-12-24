import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { bootstrapRolesSql, migrate } from "@stratum-hq/lib";
import { publishedCli1x, publishedLib1x } from "./helpers/published-1x.js";
import { readSchema } from "./helpers/schema-catalog.js";

/**
 * migrate() and bootstrapRolesSql() refuse PostgreSQL 15. PG15_DATABASE_URL names a superuser of a
 * server of that version, which one CI job starts for this test.
 */

const URL_15 = process.env.PG15_DATABASE_URL;

describe.skipIf(!URL_15)("migrate() on PostgreSQL 15", () => {
  it("fails and creates no table in a new database", async () => {
    const server = new pg.Client({ connectionString: URL_15 });
    await server.connect();
    await server.query("DROP DATABASE IF EXISTS pre_15_new WITH (FORCE)");
    await server.query("CREATE DATABASE pre_15_new");
    const url = new URL(URL_15!);
    url.pathname = "/pre_15_new";
    const pool = new pg.Pool({ connectionString: url.toString() });
    const relations = async () =>
      (await pool.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace")).rows;
    try {
      const { rows } = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
      expect(Math.floor(Number(rows[0].server_version_num) / 10000)).toBe(15);
      expect(await relations()).toEqual([]);

      await expect(migrate({ pool })).rejects.toThrow(
        /^\[stratum\] The 2\.0 migration changed nothing: the server is PostgreSQL 15\.\d+\. Upgrade the server/,
      );

      expect(await relations()).toEqual([]);
    } finally {
      await pool.end();
      // Not WITH (FORCE): a terminated session is an uncaught error in the test process.
      await server.query("DROP DATABASE IF EXISTS pre_15_new");
      await server.end();
    }
  });

  it("fails and changes nothing in a 1.11 database, which the 1.11 doctor fails too", async () => {
    const pool = new pg.Pool({ connectionString: URL_15, max: 1 });
    const state = async () => {
      const client = await pool.connect();
      try {
        const rows = await client.query("SELECT name, applied_at::text FROM pre_15._migrations ORDER BY name");
        return [...(await readSchema(client)), ...rows.rows.map((r) => JSON.stringify(r))];
      } finally {
        client.release();
      }
    };
    try {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS ltree; CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
        CREATE SCHEMA pre_15; SET search_path = pre_15, public`);
      await (await publishedLib1x()).migrate({ pool });
      const before = await state();
      const doctor = spawnSync(process.execPath, [await publishedCli1x(), "doctor", "--target", "2.0", "--database-url", URL_15!], {
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1", DATABASE_ADMIN_URL: "" },
        timeout: 60000,
      });
      expect(doctor.stdout).toMatch(/✗ Server version/);
      expect(doctor.status).toBe(1);

      await expect(migrate({ pool })).rejects.toThrow("Upgrade the server to PostgreSQL 16 or later");

      expect(await state()).toEqual(before);
    } finally {
      await pool.query("RESET search_path; DROP SCHEMA IF EXISTS pre_15 CASCADE");
      await pool.end();
    }
  }, 300_000);

  it("runs no statement of bootstrapRolesSql() and states the server it needs", async () => {
    const pool = new pg.Pool({ connectionString: URL_15, max: 1 });
    const sql = bootstrapRolesSql({ controlRole: "pre_15_control", adminRole: "pre_15_admin" });
    try {
      await expect(pool.query(sql)).rejects.toThrow(
        /^Stratum needs PostgreSQL 16 or later\. The server is PostgreSQL 15\.\d+/,
      );

      const roles = await pool.query("SELECT rolname FROM pg_roles WHERE rolname = 'pre_15_control'");
      expect(roles.rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
