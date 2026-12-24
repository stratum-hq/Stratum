import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import pg from "pg";
import { FIXTURE_DIR, STARTING_POINTS, restoreStoredDatabase } from "./helpers/upgrade-fixtures.js";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

// The table "Starting points" in docs/specs/features/00-foundation.md, the
// 1.11 database of docs/specs/features/03-schema.md, and the variant with the
// old migration name.
const EXPECTED = [
  ["1.0.0", "019_rls_policies.sql"],
  ["1.2.1", "021_tenant_status_suspended.sql"],
  ["1.3.0", "027_tenant_status_pending.sql"],
  ["1.4.0", "028_ancestry_path_prefix_index.sql"],
  ["1.6.0", "030_redact_url_credentials_audit.sql"],
  ["1.7.0", "031_subtree_read_scope.sql"],
  ["1.10.1", "033_api_keys_tenant_index.sql"],
  ["1.10.2", "034_restorable_ancestry_trigger.sql"],
  ["1.11.0", "035_tenant_domains.sql"],
  ["1.0.0-sort-order-alias", "019_rls_policies.sql"],
];

const BASE_TABLES = [
  "_migrations",
  "abac_policies",
  "api_keys",
  "audit_logs",
  "config_entries",
  "consent_records",
  "permission_policies",
  "principal_roles",
  "regions",
  "roles",
  "tenants",
  "webhook_deliveries",
  "webhook_events",
  "webhooks",
];

/** The tables of the schema whose last migration is `lastMigration`. */
function tablesAt(lastMigration: string): string[] {
  const number = Number(lastMigration.slice(0, 3));
  return [
    ...BASE_TABLES,
    ...(number >= 20 ? ["usage_events"] : []),
    ...(number >= 32 ? ["stratum_security"] : []),
    ...(number >= 35 ? ["tenant_domains"] : []),
  ].sort();
}

const databaseFor = (name: string): string => scratchDatabase(`upgrade_${name.replace(/\W/g, "_")}`);

let su: pg.Client;

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
});

afterAll(async () => {
  await su.end();
});

describe("stored 1.x databases", () => {
  it("lists each starting point with its last migration", () => {
    expect(STARTING_POINTS.map((p) => [p.name, p.lastMigration])).toEqual(EXPECTED);
  });

  it("has one file for each starting point, and no other", () => {
    const files = fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toEqual(EXPECTED.map(([name]) => `${name}.sql`).sort());
  });

  describe.each(STARTING_POINTS)("$name", (point) => {
    const database = databaseFor(point.name);
    let db: pg.Client;

    beforeAll(async () => {
      await su.query(`DROP DATABASE IF EXISTS "${database}"`);
      await su.query(`CREATE DATABASE "${database}"`);
      await restoreStoredDatabase(point, urlFor({ database }));
      db = new pg.Client({ connectionString: urlFor({ database }) });
      await db.connect();
    });

    afterAll(async () => {
      await db?.end();
      await su.query(`DROP DATABASE IF EXISTS "${database}"`);
    });

    it("ends at the last migration of its release", async () => {
      const { rows } = await db.query<{ name: string }>("SELECT name FROM _migrations ORDER BY id DESC LIMIT 1");
      expect(rows[0].name).toBe(point.lastMigration);
    });

    it("has one row or more in each table of its release", async () => {
      const { rows } = await db.query<{ name: string }>(
        "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'",
      );
      expect(rows.map((r) => r.name).sort()).toEqual(tablesAt(point.lastMigration));
      for (const { name } of rows) {
        const count = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public."${name}"`);
        expect(count.rows[0].n, name).toBeGreaterThan(0);
      }
    });

    it("has a tenant tree of three levels", async () => {
      const { rows } = await db.query(
        `SELECT 1 FROM tenants leaf
           JOIN tenants middle ON middle.id = leaf.parent_id
           JOIN tenants root ON root.id = middle.parent_id AND root.parent_id IS NULL
          WHERE leaf.depth = 2
            AND leaf.ancestry_path = '/' || root.id || '/' || middle.id
            AND leaf.ancestry_ltree IS NOT NULL`,
      );
      expect(rows.length).toBeGreaterThan(0);
    });

    it("keeps the old migration name only in the variant", async () => {
      const { rows } = await db.query<{ name: string }>("SELECT name FROM _migrations WHERE name LIKE '002_sort%'");
      expect(rows.map((r) => r.name)).toEqual(point.oldMigrationName ? [point.oldMigrationName] : []);
    });

    it("keeps the grants of the control role", async () => {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants
          WHERE grantee = 'stratum_control' AND table_name = 'tenants'`,
      );
      expect(rows[0].n > 0).toBe(point.controlRole !== undefined);
    });

    it("keeps the control role as the owner of its functions", async () => {
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_proc
          WHERE pronamespace = 'public'::regnamespace
            AND pg_get_userbyid(proowner) = 'stratum_control'`,
      );
      expect(rows[0].n).toBe(point.controlRole ? 4 : 0);
    });
  });
});
