import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { migrate, migrateAllSchemas, Stratum } from "@stratum-hq/lib";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * A backup of a migrated database restores completely. pg_restore runs with an
 * empty search_path, so an object that names another object without its
 * schema cannot be created again.
 *
 * pg_dump and pg_restore run inside the container of the test server, so their
 * version always matches it. Without such a container the test is skipped,
 * except in CI.
 */

const SOURCE_DB = scratchDatabase("dump_source");
const RESTORED_DB = scratchDatabase("dump_restored");
const { port, username } = new URL(BASE_URL);

function docker(args: string[], input?: Buffer) {
  return spawnSync("docker", args, { input, maxBuffer: 64 * 1024 * 1024 });
}

const container = docker(["ps", "--filter", `publish=${port || "5432"}`, "--format", "{{.Names}}"])
  .stdout?.toString()
  .trim()
  .split("\n")[0];

/** Every schema object whose definition PostgreSQL can print, except those of extensions. */
async function schemaObjects(pool: pg.Pool): Promise<string[]> {
  const res = await pool.query<{ def: string }>(`
    SELECT 'trigger ' || pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname IN ('public', 'tenant_acme')
    UNION ALL
    SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace IN ('public'::regnamespace, 'tenant_acme'::regnamespace) AND conrelid <> 0
    UNION ALL
    SELECT 'policy ' || p::text FROM pg_policies p
    UNION ALL
    SELECT 'function ' || pg_get_functiondef(p.oid) FROM pg_proc p
     WHERE p.pronamespace IN ('public'::regnamespace, 'tenant_acme'::regnamespace)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    ORDER BY def`);
  return res.rows.map((r) => r.def);
}

describe.skipIf(!container && !process.env.CI)("pg_dump and pg_restore of a migrated database", () => {
  let su: pg.Client;
  let source: pg.Pool;
  let restored: pg.Pool;

  beforeAll(async () => {
    su = new pg.Client({ connectionString: BASE_URL });
    await su.connect();
    for (const db of [SOURCE_DB, RESTORED_DB]) {
      await su.query(`DROP DATABASE IF EXISTS "${db}"`);
      await su.query(`CREATE DATABASE "${db}"`);
    }
    source = new pg.Pool({ connectionString: urlFor({ database: SOURCE_DB }), max: 5 });
    restored = new pg.Pool({ connectionString: urlFor({ database: RESTORED_DB }), max: 2 });
  });

  afterAll(async () => {
    await source?.end();
    await restored?.end();
    for (const db of [SOURCE_DB, RESTORED_DB]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
    await su.end();
  });

  it("restores without an error, with every trigger", async () => {
    await migrate({ pool: source });
    const stratum = new Stratum({ pool: source, adminPool: source });
    const root = await stratum.createTenant({ name: "Root", slug: "root" });
    const child = await stratum.createTenant({ name: "Child", slug: "child", parent_id: root.id });
    const leaf = await stratum.createTenant({ name: "Leaf", slug: "leaf", parent_id: child.id });
    // A tenant schema holds its own copy of the Stratum tables and triggers.
    await stratum.createTenant({ name: "Acme", slug: "acme", isolation_strategy: "SCHEMA_PER_TENANT" });
    await source.query("CREATE SCHEMA tenant_acme");
    expect((await migrateAllSchemas({ pool: source })).failed).toEqual([]);

    const dump = docker(["exec", container!, "pg_dump", "-U", username, "-Fc", SOURCE_DB]);
    expect(dump.stderr.toString()).toBe("");
    const restore = docker(
      ["exec", "-i", container!, "pg_restore", "-U", username, "--exit-on-error", "-d", RESTORED_DB],
      dump.stdout,
    );
    expect(restore.stderr.toString()).toBe("");
    expect(restore.status).toBe(0);

    const objects = await schemaObjects(source);
    expect(objects.filter((o) => o.includes("guard_tenant_tree_columns"))).toHaveLength(2);
    expect(await schemaObjects(restored)).toEqual(objects);

    // The restored database keeps the tree, and its trigger still refuses a cycle.
    const { rows } = await restored.query("SELECT ancestry_path AS path FROM tenants WHERE id = $1", [leaf.id]);
    expect(rows[0].path).toBe(`/${root.id}/${child.id}`);
    await expect(restored.query("UPDATE tenants SET parent_id = $1 WHERE id = $2", [leaf.id, root.id])).rejects.toThrow(
      /cannot be its own ancestor/,
    );
  });
});
