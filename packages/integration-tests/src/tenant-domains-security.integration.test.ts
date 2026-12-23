import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { bootstrapRolesSql, migrate, migrateAllSchemas, stratumPolicyDrift } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * The security of the table tenant_domains (migration 035): the application
 * login of the role model has no privilege on it, whether `stratum db roles`
 * ran before the migration or after it. Each case uses a database of its own.
 */

const PASSWORD = "domains_pw";
const APP = `${ROLE_PREFIX}domains_app`;
const OWNER = `${ROLE_PREFIX}domains_owner`;
const CONTROL = `${ROLE_PREFIX}domains_control`;
const MIGRATION = "035_tenant_domains.sql";

let su: pg.Client;
const databases: string[] = [];
const pools: pg.Pool[] = [];

function pool(url: string): pg.Pool {
  const p = new pg.Pool({ connectionString: url, max: 2 });
  pools.push(p);
  return p;
}

/** A new database, with the default privileges that give the application login each new table. */
async function createDatabase(suffix: string): Promise<{ name: string; db: pg.Pool }> {
  const name = scratchDatabase(`domains_${suffix}`);
  await su.query(`DROP DATABASE IF EXISTS "${name}"`);
  await su.query(`CREATE DATABASE "${name}"`);
  databases.push(name);
  const db = pool(urlFor({ database: name }));
  await db.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS ltree`);
  await db.query(`GRANT USAGE ON SCHEMA public TO "${APP}"`);
  await db.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${APP}"`);
  return { name, db };
}

async function selectAsApp(database: string): Promise<string> {
  const app = pool(urlFor({ user: APP, password: PASSWORD, database }));
  return app.query("SELECT * FROM tenant_domains").then(
    () => "allowed",
    (err: { code: string }) => err.code,
  );
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  for (const role of [APP, OWNER]) await dropTestRole(su, role);
  await su.query(`CREATE ROLE "${APP}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await su.query(`CREATE ROLE "${OWNER}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
});

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  for (const name of databases) await su.query(`DROP DATABASE IF EXISTS "${name}"`);
  for (const role of [APP, OWNER, CONTROL]) await dropTestRole(su, role);
  await su.end();
});

describe("the privileges of the application login on tenant_domains", () => {
  it("are none when stratum db roles runs after migration 035", async () => {
    const { name, db } = await createDatabase("after");
    await migrate({ pool: db, controlRole: CONTROL });

    await db.query(bootstrapRolesSql({ appRole: APP, controlRole: CONTROL }));

    expect(await selectAsApp(name)).toBe("42501");
  });

  it("are none when stratum db roles runs before migration 035", async () => {
    const { name, db } = await createDatabase("before");
    // A database that a release without migration 035 migrated.
    await db.query("CREATE TABLE _migrations (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    await db.query("INSERT INTO _migrations (name) VALUES ($1)", [MIGRATION]);
    await migrate({ pool: db, controlRole: CONTROL });
    await db.query(bootstrapRolesSql({ appRole: APP, controlRole: CONTROL }));
    await db.query("DELETE FROM _migrations WHERE name = $1", [MIGRATION]);

    await migrate({ pool: db, controlRole: CONTROL });

    expect(await selectAsApp(name)).toBe("42501");
  });

  it("stay the same as on api_keys when the role model does not limit the login", async () => {
    const { name, db } = await createDatabase("legacy");

    await migrate({ pool: db, controlRole: CONTROL });

    expect(await selectAsApp(name)).toBe("allowed");
  });
});

describe("row-level security of tenant_domains", () => {
  it("is forced with the tenant policy when the control role is not applied", async () => {
    const { name, db } = await createDatabase("no_control");
    await db.query(`GRANT CREATE ON SCHEMA public TO "${OWNER}"`);
    const owner = pool(urlFor({ user: OWNER, password: PASSWORD, database: name }));

    await migrate({ pool: owner, controlRole: `${CONTROL}_absent` });

    const table = await db.query(
      `SELECT relrowsecurity AS on, relforcerowsecurity AS forced,
              (SELECT array_agg(policyname::text ORDER BY policyname) FROM pg_policies
                WHERE schemaname = 'public' AND tablename = 'tenant_domains') AS policies
         FROM pg_class WHERE oid = 'public.tenant_domains'::regclass`,
    );
    expect(table.rows[0]).toEqual({ on: true, forced: true, policies: ["tenant_isolation"] });
  });

  it("is part of the policy check of stratum doctor", async () => {
    const { db } = await createDatabase("drift");
    await migrate({ pool: db, controlRole: CONTROL });
    expect(await stratumPolicyDrift(db)).toEqual([]);

    await db.query("DROP POLICY tenant_isolation ON tenant_domains");

    expect(await stratumPolicyDrift(db)).toEqual(["tenant_domains: policy tenant_isolation is missing"]);
  });

  it("is forced in the schema of a tenant after migrateAllSchemas", async () => {
    const { db } = await createDatabase("schemas");
    await migrate({ pool: db, controlRole: CONTROL });
    await db.query(
      `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy)
       VALUES ('s', 'dom_schema', '/', 'SCHEMA_PER_TENANT')`,
    );
    await db.query("CREATE SCHEMA tenant_dom_schema");

    const result = await migrateAllSchemas({ pool: db, controlRole: CONTROL });

    expect(result.failed).toEqual([]);
    const table = await db.query(
      `SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 'tenant_dom_schema.tenant_domains'::regclass`,
    );
    expect(table.rows[0]).toEqual({ on: true, forced: true });
  });
});
