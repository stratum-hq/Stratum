import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { migrate } from "@stratum-hq/lib";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * Some Stratum tables hold credentials: api_keys, webhooks, regions,
 * config_entries and tenants. PUBLIC is each login of the server, so a new
 * database must give it no privilege on them. The test reads each table and
 * view of the schema, so that a later table is in it too.
 */

const database = scratchDatabase("public_privileges");
let su: pg.Client;
let pool: pg.Pool;

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.query(`CREATE DATABASE "${database}"`);
  pool = new pg.Pool({ connectionString: urlFor({ database }), max: 1 });
  await migrate({ pool });
});

afterAll(async () => {
  await pool?.end();
  await su?.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su?.end();
});

/** Return each privilege of PUBLIC (grantee 0) on a table, a view or a column. */
async function publicPrivileges(client: pg.ClientBase | pg.Pool): Promise<string[]> {
  const { rows } = await client.query<{ grant: string }>(
    `SELECT c.relname || ': ' || acl.privilege_type AS "grant"
       FROM pg_class c, aclexplode(c.relacl) acl
      WHERE c.relnamespace = 'public'::regnamespace AND acl.grantee = 0
      UNION ALL
     SELECT c.relname || '.' || a.attname || ': ' || acl.privilege_type
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid, aclexplode(a.attacl) acl
      WHERE c.relnamespace = 'public'::regnamespace AND acl.grantee = 0
      ORDER BY 1`,
  );
  return rows.map((r) => r.grant);
}

describe("privileges of PUBLIC on a new database", () => {
  it("gives PUBLIC no privilege on a table that holds credentials, or on any other table", async () => {
    const { rows } = await pool.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'",
    );
    expect(rows.map((r) => r.relname)).toEqual(
      expect.arrayContaining(["api_keys", "webhooks", "regions", "config_entries", "tenants"]),
    );
    expect(await publicPrivileges(pool)).toEqual([]);
  });

  it("reports a privilege of PUBLIC on a table and on a column", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("GRANT SELECT ON api_keys TO PUBLIC");
      await client.query("GRANT SELECT (secret_hash) ON webhooks TO PUBLIC");
      expect(await publicPrivileges(client)).toEqual(["api_keys: SELECT", "webhooks.secret_hash: SELECT"]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
