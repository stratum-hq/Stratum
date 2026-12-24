import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import type pg from "pg";
import { createIsolationPolicy, createPolicy, migrateTable } from "@stratum-hq/db-adapters";
import { getPool, closePool, runMigrations } from "./helpers/db.js";

/**
 * createPolicy, createIsolationPolicy and migrateTable refuse a table with a
 * policy that reads app.bypass_rls or calls stratum_legacy_bypass(), with the
 * expression as PostgreSQL stores it in pg_policies. They change nothing.
 */

const TABLE = "legacy_path_orders";
const TENANT = "tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid";
const POLICIES = {
  "reads app.bypass_rls": `current_setting('app.bypass_rls', true) = 'on' OR ${TENANT}`,
  "calls stratum_legacy_bypass()": `(SELECT legacy_path_fn.stratum_legacy_bypass()) OR ${TENANT}`,
};

let client: pg.PoolClient;

beforeAll(async () => {
  await runMigrations();
  client = await getPool().connect();
});

afterAll(async () => {
  client.release();
  await closePool();
});

beforeEach(async () => {
  await client.query("BEGIN");
  // A 2.0 schema has no such function. A table of a user can call its own.
  await client.query("CREATE SCHEMA legacy_path_fn");
  await client.query(
    "CREATE FUNCTION legacy_path_fn.stratum_legacy_bypass() RETURNS boolean LANGUAGE sql AS 'SELECT false'",
  );
  await client.query(`CREATE TABLE ${TABLE} (id int)`);
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

/** The columns, the RLS flags and the policies of the table. */
async function shape(): Promise<unknown> {
  const res = await client.query(
    `SELECT (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
              WHERE attrelid = c.oid AND attnum > 0) AS columns,
            relrowsecurity, relforcerowsecurity,
            (SELECT array_agg(policyname::text ORDER BY policyname) FROM pg_policies WHERE tablename = $1) AS policies
       FROM pg_class c WHERE c.oid = to_regclass($1)`,
    [TABLE],
  );
  return res.rows[0];
}

describe.each(Object.entries(POLICIES))("a table with a policy that %s", (_name, expression) => {
  it.each(Object.entries({ createPolicy, createIsolationPolicy, migrateTable }))(
    "%s throws and changes nothing",
    async (_fn, run) => {
      // createPolicy and createIsolationPolicy expect the column; migrateTable adds it.
      await client.query(`ALTER TABLE ${TABLE} ADD COLUMN ${run === migrateTable ? "other_tenant" : "tenant_id"} uuid`);
      const using = run === migrateTable ? expression.replace("tenant_id =", "other_tenant =") : expression;
      await client.query(`CREATE POLICY old_path ON ${TABLE} USING (${using})`);
      const before = await shape();

      await expect(run(client, TABLE)).rejects.toThrow(/"old_path" reads app\.bypass_rls or calls/);
      expect(await shape()).toEqual(before);
    },
  );
});
