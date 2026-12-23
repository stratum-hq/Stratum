import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { RawAdapter, withRlsBypass, withTenantContext } from "@stratum-hq/db-adapters";

/**
 * With a client-side query_timeout, a slow statement fails in the client while
 * the server still runs it, and the ROLLBACK that follows times out too. That
 * connection is still inside the first tenant's transaction, so it must not go
 * back to the pool. The pool holds one connection, so a reused one is the only
 * one the next caller can get.
 */

const URL =
  process.env.DATABASE_URL || "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";
const TABLE = "rollback_timeout_test";
const A = "0a0a0a0a-0000-4000-8000-00000000000a";
const B = "0b0b0b0b-0000-4000-8000-00000000000b";

let admin: pg.Pool;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: URL });
  await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
  await admin.query(`CREATE TABLE ${TABLE} (writer text)`);
});

afterAll(async () => {
  await admin.query(`DROP TABLE IF EXISTS ${TABLE}`);
  await admin.end();
});

async function settingsAfter(slow: (pool: pg.Pool) => Promise<unknown>) {
  const pool = new pg.Pool({ connectionString: URL, max: 1, query_timeout: 200 });
  pool.on("error", () => {});
  try {
    // The caller sees the error of its own statement.
    await expect(slow(pool)).rejects.toThrow("Query read timeout");
    await admin.query("SELECT pg_sleep(1)");
    const r = await pool.query(
      `SELECT coalesce(current_setting('app.current_tenant_id', true), '') AS tenant,
              coalesce(current_setting('app.bypass_rls', true), '') AS bypass`,
    );
    // Another tenant's commit must not save the failed write.
    await withTenantContext(pool, B, (c) => c.query("SELECT 1"));
    const rows = await admin.query(`SELECT writer FROM ${TABLE}`);
    return { ...r.rows[0], rows: rows.rows };
  } finally {
    await pool.end();
  }
}

const clean = { tenant: "", bypass: "", rows: [] };

describe("a transaction whose ROLLBACK times out", () => {
  it("does not hand its connection to the next caller (withTenantContext)", async () => {
    const seen = await settingsAfter((pool) =>
      withTenantContext(pool, A, async (c) => {
        await c.query(`INSERT INTO ${TABLE} VALUES ('a')`);
        await c.query("SELECT pg_sleep(0.8)");
      }),
    );
    expect(seen).toEqual(clean);
  });

  it("does not hand its connection to the next caller (withRlsBypass)", async () => {
    const seen = await settingsAfter((pool) => withRlsBypass(pool, (c) => c.query("SELECT pg_sleep(0.8)")));
    expect(seen).toEqual(clean);
  });

  it("does not hand its connection to the next caller (RawAdapter)", async () => {
    const seen = await settingsAfter((pool) =>
      new RawAdapter(pool).query(A, `INSERT INTO ${TABLE} SELECT 'a' FROM pg_sleep(0.8)`),
    );
    expect(seen).toEqual(clean);
  });
});
