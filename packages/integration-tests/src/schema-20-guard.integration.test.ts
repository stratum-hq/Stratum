import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATIONS_1X, is20Schema, migrate, migrateAllSchemas } from "@stratum-hq/lib";
import { lockLegacySwitch, publishedLib1x } from "./helpers/published-1x.js";
import { readSchema } from "./helpers/schema-catalog.js";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * What a run of migrate() does to a schema that is on 2.0, and to a
 * `_migrations` table that also holds names of the application.
 */

const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../lib");
const FILES = fs.readdirSync(path.join(LIB, "src/migrations")).filter((f) => f.endsWith(".sql")).sort();
/** A 2.x file that a later release could add. It sorts after each file of this release. */
const LATER = "999_later_probe.sql";
const TENANT_SCHEMA = "tenant_guard";

/** Names that an application can keep in a table _migrations of its own. */
const APPLICATION_NAMES = ["100_app_users.sql", "20240101_init.sql", "2024_orders.sql", "1700000000000_users.sql"];

let su: pg.Client;
/** The library with the file LATER, loaded from a copy of the built package. */
let laterLib: typeof import("@stratum-hq/lib");
let laterCopy: string;
const databases: string[] = [];
const pools: pg.Pool[] = [];

async function createDatabase(suffix: string): Promise<pg.Pool> {
  const database = scratchDatabase(suffix);
  await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.query(`CREATE DATABASE "${database}"`);
  databases.push(database);
  const pool = new pg.Pool({ connectionString: urlFor({ database }), max: 3 });
  pools.push(pool);
  return pool;
}

async function createTenantSchema(pool: pg.Pool): Promise<void> {
  await pool.query(
    `INSERT INTO public.tenants (name, slug, ancestry_path, isolation_strategy)
     VALUES ('guard', 'guard', 'guard', 'SCHEMA_PER_TENANT')`,
  );
  await pool.query(`CREATE SCHEMA ${TENANT_SCHEMA}`);
}

async function schemaDump(pool: pg.Pool): Promise<string[]> {
  const client = new pg.Client(pool.options);
  await client.connect();
  try {
    return await readSchema(client);
  } finally {
    await client.end();
  }
}

async function appliedMigrations(pool: pg.Pool, schema: string): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(`SELECT name FROM ${schema}._migrations ORDER BY name`);
  return rows.map((r) => r.name);
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  // The copy is inside the package, so that it finds the dependencies of lib.
  // The other test files read the built folder, which must not change.
  const cache = path.join(LIB, "node_modules/.cache");
  fs.mkdirSync(cache, { recursive: true });
  laterCopy = fs.mkdtempSync(path.join(cache, "later-"));
  fs.cpSync(path.join(LIB, "dist"), laterCopy, { recursive: true });
  fs.writeFileSync(path.join(laterCopy, "migrations", LATER), "CREATE TABLE later_probe (id integer);\n");
  laterLib = createRequire(import.meta.url)(path.join(laterCopy, "index.js")) as typeof laterLib;
});

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  for (const database of databases) await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.end();
  fs.rmSync(laterCopy, { recursive: true, force: true });
});

describe("a schema that is on 2.0", () => {
  it("does not change when migrate() and migrateAllSchemas() run again", async () => {
    const pool = await createDatabase("guard_again");
    await migrate({ pool });
    await createTenantSchema(pool);
    await migrateAllSchemas({ pool });
    const schemaBefore = await schemaDump(pool);
    const namesBefore = await appliedMigrations(pool, TENANT_SCHEMA);

    await migrate({ pool });
    const result = await migrateAllSchemas({ pool });

    expect(result).toEqual({ succeeded: [TENANT_SCHEMA], failed: [] });
    expect(await schemaDump(pool)).toEqual(schemaBefore);
    expect(await appliedMigrations(pool, TENANT_SCHEMA)).toEqual(namesBefore);
  });

  it("gets a later 2.x file one time from migrate() and migrateAllSchemas(), without the 2.0 step", async () => {
    const pool = await createDatabase("guard_later");
    await migrate({ pool });
    await createTenantSchema(pool);
    await migrateAllSchemas({ pool });
    // A second run of the 2.0 step would fail on a schema on 2.0.
    await pool.query("DELETE FROM public._migrations WHERE name = '100_schema_20.sql'");
    await pool.query("INSERT INTO public._migrations (name) VALUES ('101_other.sql')");

    for (let run = 0; run < 2; run++) {
      await laterLib.migrate({ pool });
      expect((await laterLib.migrateAllSchemas({ pool })).failed).toEqual([]);
    }

    for (const schema of ["public", TENANT_SCHEMA]) {
      expect(await appliedMigrations(pool, schema)).toContain(LATER);
      const probe = await pool.query("SELECT to_regclass($1) IS NOT NULL AS found", [`${schema}.later_probe`]);
      expect(probe.rows[0].found, schema).toBe(true);
    }
    expect(await appliedMigrations(pool, "public")).not.toContain("100_schema_20.sql");
  });
});

describe("a _migrations table that also has names of the application", () => {
  const all = [...MIGRATIONS_1X, ...FILES, ...APPLICATION_NAMES];

  const addNames = async (pool: pg.Pool, schema: string): Promise<void> => {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${schema}._migrations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query(`INSERT INTO ${schema}._migrations (name) SELECT unnest($1::text[])`, [APPLICATION_NAMES]);
  };

  it("gets the 2.0 schema from migrate() in an empty database", async () => {
    const pool = await createDatabase("guard_app_names");
    await addNames(pool, "public");

    await migrate({ pool });

    expect(await is20Schema(pool, "public")).toBe(true);
    expect(await appliedMigrations(pool, "public")).toEqual([...all].sort());
  });

  it("gets the 2.0 migration from migrate() in a 1.x database", async () => {
    const pool = await createDatabase("guard_app_names_1x");
    await (await publishedLib1x()).migrate({ pool });
    await lockLegacySwitch(pool);
    await addNames(pool, "public");

    await migrate({ pool });

    expect(await is20Schema(pool, "public")).toBe(true);
    expect(await appliedMigrations(pool, "public")).toEqual(expect.arrayContaining(all));
  });

  it("gets the 2.0 schema from migrateAllSchemas() in an empty schema", async () => {
    const pool = await createDatabase("guard_app_names_tenant");
    await migrate({ pool });
    await createTenantSchema(pool);
    await addNames(pool, TENANT_SCHEMA);

    expect((await migrateAllSchemas({ pool })).failed).toEqual([]);

    expect(await is20Schema(pool, TENANT_SCHEMA)).toBe(true);
    expect(await appliedMigrations(pool, TENANT_SCHEMA)).toEqual([...all].sort());
  });
});

describe("is20Schema", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await createDatabase("guard_names");
  });

  it("gives false for a schema without a _migrations table, or without the schema", async () => {
    expect(await is20Schema(pool, "public")).toBe(false);
    expect(await is20Schema(pool, "no_such_schema")).toBe(false);
  });

  it("gives true only for a name with three digits from 100 to 999 and an underscore", async () => {
    await pool.query(
      "CREATE TABLE public._migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    await pool.query("CREATE TABLE public.tenants (id int, ancestry_path text)");
    const found = async (name: string): Promise<boolean> => {
      await pool.query("DELETE FROM public._migrations");
      await pool.query("INSERT INTO public._migrations (name) VALUES ($1)", [name]);
      return is20Schema(pool, "public");
    };

    expect(await found("99_x.sql")).toBe(false);
    expect(await found("099_x.sql")).toBe(false);
    expect(await found("x_100.sql")).toBe(false);
    expect(await found("100_x.sql")).toBe(true);
    expect(await found("999_x.sql")).toBe(true);
    const others = APPLICATION_NAMES.filter((name) => !name.startsWith("100_"));
    for (const name of ["1000_x.sql", "100.sql", "100x.sql", ...others]) {
      expect(await found(name), name).toBe(false);
    }
  });

  it("gives false for a 2.0 name when tenants has the column ancestry_ltree, or does not exist", async () => {
    await pool.query("DELETE FROM public._migrations");
    await pool.query("INSERT INTO public._migrations (name) VALUES ('100_app_users.sql')");
    await pool.query("ALTER TABLE public.tenants ADD COLUMN ancestry_ltree text");
    expect(await is20Schema(pool, "public")).toBe(false);
    await pool.query("DROP TABLE public.tenants");
    expect(await is20Schema(pool, "public")).toBe(false);
  });

  it("gives false for a table tenants of the application, which has no column ancestry_path", async () => {
    const other = await createDatabase("guard_app_own");
    await other.query("CREATE TABLE public._migrations (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
    await other.query("INSERT INTO public._migrations (name) VALUES ('100_add_invoices')");
    await other.query("CREATE TABLE public.tenants (id int)");

    expect(await is20Schema(other, "public")).toBe(false);
    await expect(migrate({ pool: other })).rejects.toThrow(/The 2.0 migration changed nothing/);
  });

  it("creates the schema when _migrations of the application has no unique name", async () => {
    const other = await createDatabase("guard_app_no_unique");
    await other.query("CREATE TABLE public._migrations (name TEXT)");
    await other.query("INSERT INTO public._migrations (name) VALUES ('99_x.sql')");

    await migrate({ pool: other });

    expect(await appliedMigrations(other, "public")).toEqual([...MIGRATIONS_1X, ...FILES, "99_x.sql"].sort());
  });

  it("lets migrate() create the schema when the only other name is below 100", async () => {
    await pool.query("DELETE FROM public._migrations");
    await pool.query("INSERT INTO public._migrations (name) VALUES ('99_x.sql')");
    await migrate({ pool });
    expect(await appliedMigrations(pool, "public")).toEqual([...MIGRATIONS_1X, ...FILES, "99_x.sql"].sort());
  });
});
