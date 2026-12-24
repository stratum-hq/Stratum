import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import pg from "pg";
import { migrate } from "@stratum-hq/lib";
import { publishedCli1x, publishedLib1x, rolesAndLock1x } from "./helpers/published-1x.js";
import { BASE_URL, ROLE_PREFIX, controlRoleName, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * The published 1.11 library with adminPool, on a database that migrate() of
 * 2.0 upgraded: a rolling deploy runs 1.11 processes beside the 2.0 schema.
 */

const ADMIN = `${ROLE_PREFIX}old_admin`;
const APP = `${ROLE_PREFIX}old_app`;
const PASSWORD = "old_pw";
const HMAC_ENV = "STRATUM_API_KEY_HMAC_SECRET";

type Lib = Awaited<ReturnType<typeof publishedLib1x>>;
type Stratum = InstanceType<Lib["Stratum"]>;

let su: pg.Client;
let lib1x: Lib;
let database: string;
let hmacBefore: string | undefined;
const pools: pg.Pool[] = [];
const warnings: string[] = [];
const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (message: string) => warnings.push(message) };

function poolFor(user: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: urlFor({ database, user, password: PASSWORD }), max: 3 });
  pools.push(pool);
  return pool;
}

/** A 1.11 instance as a production deploy makes it, initialized. */
async function start(autoMigrate = false): Promise<Stratum> {
  const stratum = new lib1x.Stratum({ pool: poolFor(APP), adminPool: poolFor(ADMIN), enforceRls: true, autoMigrate, logger });
  await stratum.initialize();
  return stratum;
}

/** Create, read, change, move and archive tenants. */
async function tenantOperations(stratum: Stratum, prefix: string): Promise<void> {
  const root = await stratum.createTenant({ name: "Root", slug: `${prefix}_root` });
  const other = await stratum.createTenant({ name: "Other", slug: `${prefix}_other` });
  const child = await stratum.createTenant({ name: "Child", slug: `${prefix}_child`, parent_id: root.id });
  const leaf = await stratum.createTenant({ name: "Leaf", slug: `${prefix}_leaf`, parent_id: child.id });
  expect((await stratum.updateTenant(leaf.id, { name: "Leaf 2" })).name).toBe("Leaf 2");
  expect((await stratum.getAncestors(leaf.id)).map((t) => t.id)).toEqual([root.id, child.id]);

  const moved = await stratum.moveTenant(child.id, other.id);
  expect(moved.parent_id).toBe(other.id);
  expect((await stratum.getTenant(leaf.id)).ancestry_path).toBe(`/${other.id}/${child.id}`);
  expect((await stratum.getDescendants(other.id)).map((t) => t.id).sort()).toEqual([child.id, leaf.id].sort());
  expect((await stratum.listTenants({ limit: 100 })).data.map((t) => t.id)).toContain(leaf.id);

  await stratum.archiveTenant(leaf.id);
  expect((await stratum.getDescendants(other.id)).map((t) => t.id)).toEqual([child.id]);
}

/** Set, inherit, lock and delete config. */
async function configOperations(stratum: Stratum, prefix: string): Promise<void> {
  const root = await stratum.createTenant({ name: "Config root", slug: `${prefix}_cfg_root` });
  const child = await stratum.createTenant({ name: "Config child", slug: `${prefix}_cfg_child`, parent_id: root.id });
  await stratum.setConfig(root.id, "plan", { value: "free", locked: false });
  await stratum.setConfig(root.id, "region", { value: "eu", locked: true });
  await stratum.setConfig(child.id, "plan", { value: "paid", locked: false });
  expect(await stratum.resolveConfig(child.id)).toMatchObject({ plan: { value: "paid" }, region: { value: "eu" } });
  await expect(stratum.setConfig(child.id, "region", { value: "us", locked: false })).rejects.toThrow(/lock/i);
  await stratum.deleteConfig(child.id, "plan");
  expect(await stratum.resolveConfig(child.id)).toMatchObject({ plan: { value: "free" } });
}

/** Create, validate, list, rotate and revoke API keys. */
async function apiKeyOperations(stratum: Stratum, prefix: string): Promise<void> {
  const tenant = await stratum.createTenant({ name: "Keys", slug: `${prefix}_keys` });
  const created = await stratum.createApiKey(tenant.id, "ci");
  expect(await stratum.validateApiKey(created.plaintext_key)).toMatchObject({ tenant_id: tenant.id });
  expect((await stratum.listApiKeys(tenant.id)).map((k) => k.id)).toEqual([created.id]);
  const rotated = await stratum.rotateApiKey(created.id);
  expect(await stratum.validateApiKey(created.plaintext_key)).toBeNull();
  expect(await stratum.validateApiKey(rotated.plaintext_key)).toMatchObject({ tenant_id: tenant.id });
  expect(await stratum.revokeApiKey(rotated.id)).toBe(true);
  expect(await stratum.validateApiKey(rotated.plaintext_key)).toBeNull();
}

/** A process of 1.11 that started before the migration, with data that it wrote then. */
let running: Stratum;
let earlier: { tenant: string; key: string };

beforeAll(async () => {
  hmacBefore = process.env[HMAC_ENV];
  process.env[HMAC_ENV] = "0".repeat(64);
  lib1x = await publishedLib1x();
  const cli1x = await publishedCli1x();
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  const control = await controlRoleName(su);
  for (const role of [APP, ADMIN]) {
    await dropTestRole(su, role);
    await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  await su.query(`DO $$ BEGIN CREATE ROLE "${control}" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await su.query(`GRANT "${control}" TO "${ADMIN}" WITH INHERIT TRUE, SET TRUE`);

  database = scratchDatabase("old_lib");
  await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.query(`CREATE DATABASE "${database}" OWNER "${ADMIN}"`);
  const owner = new pg.Client({ connectionString: urlFor({ database }) });
  await owner.connect();
  await owner.query('CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"');
  await owner.end();
  await lib1x.migrate({ pool: poolFor(ADMIN), controlRole: control, applyControlRole: true });
  rolesAndLock1x(cli1x, {
    superuserUrl: urlFor({ database }),
    adminUrl: urlFor({ database, user: ADMIN, password: PASSWORD }),
    control,
    adminRole: ADMIN,
    appRole: APP,
  });

  running = await start();
  const tenant = await running.createTenant({ name: "Earlier", slug: "earlier" });
  await running.setConfig(tenant.id, "plan", { value: "free", locked: false });
  earlier = { tenant: tenant.id, key: (await running.createApiKey(tenant.id, "earlier")).plaintext_key };
  await tenantOperations(running, "before");

  await migrate({ pool: poolFor(ADMIN) });
  warnings.length = 0;
}, 600_000);

afterAll(async () => {
  for (const pool of pools) await pool.end();
  await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  for (const role of [APP, ADMIN]) await dropTestRole(su, role);
  await su.end();
  if (hmacBefore === undefined) delete process.env[HMAC_ENV];
  else process.env[HMAC_ENV] = hmacBefore;
}, 120_000);

describe("a 1.11 process that started before the 2.0 migration", () => {
  it("reads what it wrote before", async () => {
    expect((await running.getTenant(earlier.tenant)).slug).toBe("earlier");
    expect(await running.resolveConfig(earlier.tenant)).toMatchObject({ plan: { value: "free" } });
    expect(await running.validateApiKey(earlier.key)).toMatchObject({ tenant_id: earlier.tenant });
  });

  it("does tenant operations", () => tenantOperations(running, "running"));
  it("does config operations", () => configOperations(running, "running"));
  it("does API key operations", () => apiKeyOperations(running, "running"));
});

describe("a 1.11 process that starts after the 2.0 migration", () => {
  it.each([false, true])("initialize() succeeds and does each operation, with autoMigrate %s", async (autoMigrate) => {
    warnings.length = 0;
    // migrate() of 1.11 writes to the console, not to the logger of the instance.
    const console111 = vi.spyOn(console, "warn");
    let stratum: Stratum;
    try {
      stratum = await start(autoMigrate);
      const stopped = console111.mock.calls.filter((call) => String(call[0]).includes("no migration runs on a schema"));
      expect(stopped).toHaveLength(autoMigrate ? 1 : 0);
    } finally {
      console111.mockRestore();
    }
    // The check of the roles, which initialize() makes after migrate(), finds no problem.
    expect(warnings).toEqual([]);
    await tenantOperations(stratum, `new_${autoMigrate}`);
    await configOperations(stratum, `new_${autoMigrate}`);
    await apiKeyOperations(stratum, `new_${autoMigrate}`);
  });
});
