import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { migrateAllSchemas } from "@stratum-hq/lib";
import { getPool, closePool, runMigrations } from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";
import { createControlLogin } from "./helpers/role-model.js";

/**
 * migrateAllSchemas must discover SCHEMA_PER_TENANT tenants when it runs as the
 * recommended production role: NOSUPERUSER NOBYPASSRLS and a member of the
 * control role, with FORCE RLS on the tenants table. A login that cannot read
 * every tenant gets an error, and not a shorter list.
 */

const APP_ROLE = "stratum_migrate_schemas_test";
const ADMIN_ROLE = "stratum_migrate_schemas_admin";
const URL = process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";

const slug = uniqueSlug("msch");
const schema = `tenant_${slug}`;
let tenantId: string;

// A SCHEMA_PER_TENANT tenant whose schema was never provisioned.
const missingSlug = uniqueSlug("msch_missing");
// A tenant whose derived schema name exceeds 63 bytes, and the 63-byte schema
// PostgreSQL would truncate that name to (owned by some other tenant).
const longSlug = `${uniqueSlug("msch_long")}_`.padEnd(60, "x");
const truncatedSchema = `tenant_${longSlug}`.slice(0, 63);
const extraTenantIds: string[] = [];
let appPool: pg.Pool;
let adminPool: pg.Pool;

beforeAll(async () => {
  await runMigrations();
  const admin = getPool();
  await admin.query(`DO $$ BEGIN
    CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
  await admin.query(`GRANT SELECT ON tenants TO ${APP_ROLE}`);
  const res = await admin.query<{ id: string }>(
    `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy)
     VALUES ($1, $1, $1, 'SCHEMA_PER_TENANT') RETURNING id`,
    [slug],
  );
  tenantId = res.rows[0].id;
  adminPool = new pg.Pool({ connectionString: await createControlLogin(admin, ADMIN_ROLE), max: 2 });
  // The admin login creates tables in the schema and applies the control role to it.
  await admin.query(`CREATE SCHEMA ${schema} AUTHORIZATION ${ADMIN_ROLE}`);
  for (const extra of [missingSlug, longSlug]) {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy)
       VALUES ($1, $1, $1, 'SCHEMA_PER_TENANT') RETURNING id`,
      [extra],
    );
    extraTenantIds.push(r.rows[0].id);
  }
  await admin.query(`CREATE SCHEMA "${truncatedSchema}"`);

  // The connection starts with the role. A query in a "connect" handler runs
  // while pg-pool sends the first query of the caller, which pg deprecates.
  appPool = new pg.Pool({ connectionString: URL, max: 2, options: `-c role=${APP_ROLE}` });
});

afterAll(async () => {
  await appPool.end();
  await adminPool.end();
  const admin = getPool();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`DROP SCHEMA IF EXISTS "${truncatedSchema}" CASCADE`);
  await admin.query(`DELETE FROM tenants WHERE id = ANY($1)`, [[tenantId, ...extraTenantIds]]);
  await closePool();
});

describe("migrateAllSchemas under a NOBYPASSRLS role", () => {
  it("throws, and does not report a shorter list, when its login cannot read every tenant", async () => {
    await expect(migrateAllSchemas({ pool: appPool })).rejects.toThrow(/cannot read every tenant/);
  });

  it("migrates the schema of a SCHEMA_PER_TENANT tenant on an admin login that is not a superuser", async () => {
    const result = await migrateAllSchemas({ pool: adminPool });
    expect(result.succeeded).toContain(schema);
  });
});

describe("migrateAllSchemas per-schema safety", () => {
  it("reports a tenant whose schema does not exist as failed instead of using public", async () => {
    const admin = getPool();
    const before = await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public._migrations`);
    const result = await migrateAllSchemas({ pool: admin });

    expect(result.succeeded).not.toContain(`tenant_${missingSlug}`);
    expect(result.failed.map((f) => f.schema)).toContain(`tenant_${missingSlug}`);
    const after = await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public._migrations`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("never migrates the schema a too-long tenant schema name would truncate to", async () => {
    const admin = getPool();
    const result = await migrateAllSchemas({ pool: admin });

    expect(result.succeeded.some((s) => s.startsWith(truncatedSchema))).toBe(false);
    const tables = await admin.query(
      `SELECT 1 FROM pg_tables WHERE schemaname = $1`,
      [truncatedSchema],
    );
    expect(tables.rowCount).toBe(0);
  });

  it("migrates the other schemas when one tenant schema fails, and leaves that one as it was", async () => {
    const admin = getPool();
    // A table tenants that Stratum did not create: the run must not change it.
    const broken = `tenant_${uniqueSlug("msch_app")}`;
    await admin.query(
      `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy) VALUES ($1, $1, $1, 'SCHEMA_PER_TENANT')`,
      [broken.slice("tenant_".length)],
    );
    await admin.query(`CREATE SCHEMA ${broken}`);
    await admin.query(`CREATE TABLE ${broken}.tenants (id int)`);
    try {
      const result = await migrateAllSchemas({ pool: admin });

      expect(result.failed.find((f) => f.schema === broken)?.error.message).toMatch(/Stratum did not create it/);
      expect(result.succeeded).toContain(schema);
      const tables = await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [broken]);
      expect(tables.rows).toEqual([{ tablename: "tenants" }]);
    } finally {
      await admin.query(`DROP SCHEMA ${broken} CASCADE`);
      await admin.query("DELETE FROM tenants WHERE slug = $1", [broken.slice("tenant_".length)]);
    }
  });
});
