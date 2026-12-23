import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { is20Schema, migrate, migrateAllSchemas } from "@stratum-hq/lib";
import { readSchema } from "./helpers/schema-catalog.js";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

/** A 1.x release makes no change to a schema that has a 2.0 migration (FR-readiness-9). */

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../lib/src/migrations");
const FILES = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
// The migration that the tests remove, and the index that it creates.
const REMOVED = "028_ancestry_path_prefix_index.sql";
const INDEX = "idx_tenant_ancestry_path_prefix";
const TENANT_SCHEMA = "tenant_guard";

/** Names that an application can keep in a table _migrations of its own. */
const APPLICATION_NAMES = ["100_app_users.sql", "20240101_init.sql", "2024_orders.sql", "1700000000000_users.sql"];

let su: pg.Client;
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

/** The change to `tenants` that the 2.0 migration makes, which the guard looks for. */
const dropPathColumn = (schema: string): string => `ALTER TABLE ${schema}.tenants DROP COLUMN ancestry_ltree CASCADE`;

/** Makes the schema a 2.0 schema that does not have one 1.x migration. */
async function make20(pool: pg.Pool, schema: string): Promise<void> {
  await pool.query(`DELETE FROM ${schema}._migrations WHERE name = $1`, [REMOVED]);
  await pool.query(`DROP INDEX ${schema}.${INDEX}`);
  await pool.query(`INSERT INTO ${schema}._migrations (name) VALUES ('100_test.sql')`);
  await pool.query(dropPathColumn(schema));
}

/** Makes the schema a 2.0 schema in the transaction of the second file, as a concurrent 2.0 migration would. */
async function add20AfterSecondFile(pool: pg.Pool, schema: string): Promise<void> {
  await pool.query(`CREATE TABLE ${schema}._migrations (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE FUNCTION ${schema}.add_20_migration() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO ${schema}._migrations (name) VALUES ('100_test.sql');
      ${dropPathColumn(schema)};
      RETURN NULL;
    END $$`);
  await pool.query(`CREATE TRIGGER add_20_migration AFTER INSERT ON ${schema}._migrations
    FOR EACH ROW WHEN (NEW.name = '${FILES[1]}') EXECUTE FUNCTION ${schema}.add_20_migration()`);
}

/** The log lines of the guard for one schema. */
function guardLines(warn: { mock: { calls: unknown[][] } }, schema: string): string[] {
  return warn.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.includes("2.0 migration") && line.includes(`"${schema}"`));
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  for (const database of databases) await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.end();
});

describe("a schema that has a 2.0 migration", () => {
  it("does not change when migrate() runs", async () => {
    const pool = await createDatabase("guard_public");
    await migrate({ pool });
    await make20(pool, "public");
    const schemaBefore = await schemaDump(pool);
    const namesBefore = await appliedMigrations(pool, "public");
    const warn = vi.spyOn(console, "warn");

    await migrate({ pool });

    expect(await schemaDump(pool)).toEqual(schemaBefore);
    expect(await appliedMigrations(pool, "public")).toEqual(namesBefore);
    expect(guardLines(warn, "public")).toHaveLength(1);
    expect(guardLines(warn, "public")[0]).toContain("100_test.sql");
  });

  it("does not change when migrateAllSchemas() runs, and counts as succeeded", async () => {
    const pool = await createDatabase("guard_tenant");
    await migrate({ pool });
    await createTenantSchema(pool);
    expect((await migrateAllSchemas({ pool })).failed).toEqual([]);
    await make20(pool, TENANT_SCHEMA);
    const schemaBefore = await schemaDump(pool);
    const namesBefore = await appliedMigrations(pool, TENANT_SCHEMA);
    const warn = vi.spyOn(console, "warn");

    const result = await migrateAllSchemas({ pool });

    expect(result).toEqual({ succeeded: [TENANT_SCHEMA], failed: [] });
    expect(await schemaDump(pool)).toEqual(schemaBefore);
    expect(await appliedMigrations(pool, TENANT_SCHEMA)).toEqual(namesBefore);
    expect(guardLines(warn, TENANT_SCHEMA)).toHaveLength(1);
  });
});

describe("a schema whose _migrations table has names of the application", () => {
  const addNames = async (pool: pg.Pool, schema: string): Promise<void> => {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${schema}._migrations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query(`INSERT INTO ${schema}._migrations (name) SELECT unnest($1::text[])`, [APPLICATION_NAMES]);
  };
  /** Remove one 1.x migration, so that the next run must apply it. */
  const removeOne = async (pool: pg.Pool, schema: string): Promise<void> => {
    await pool.query(`DELETE FROM ${schema}._migrations WHERE name = $1`, [REMOVED]);
    await pool.query(`DROP INDEX ${schema}.${INDEX}`);
  };
  const expectApplied = async (pool: pg.Pool, schema: string): Promise<void> => {
    expect(await is20Schema(pool, schema)).toBe(false);
    expect(await appliedMigrations(pool, schema)).toEqual(expect.arrayContaining([...FILES, ...APPLICATION_NAMES]));
    const index = await pool.query("SELECT to_regclass($1) IS NOT NULL AS found", [`${schema}.${INDEX}`]);
    expect(index.rows[0].found).toBe(true);
  };

  it("gets the 1.x migrations from migrate(), in an empty and in a 1.x database", async () => {
    const pool = await createDatabase("guard_app_names");
    await addNames(pool, "public");
    await migrate({ pool });
    await expectApplied(pool, "public");

    await removeOne(pool, "public");
    await migrate({ pool });
    await expectApplied(pool, "public");
  });

  it("gets the 1.x migrations from migrateAllSchemas(), in an empty and in a 1.x schema", async () => {
    const pool = await createDatabase("guard_app_names_tenant");
    await migrate({ pool });
    await createTenantSchema(pool);
    await addNames(pool, TENANT_SCHEMA);
    expect((await migrateAllSchemas({ pool })).failed).toEqual([]);
    await expectApplied(pool, TENANT_SCHEMA);

    await removeOne(pool, TENANT_SCHEMA);
    expect((await migrateAllSchemas({ pool })).failed).toEqual([]);
    await expectApplied(pool, TENANT_SCHEMA);
  });
});

describe("a 2.0 migration that arrives between two files", () => {
  it("stops migrate() before the next file", async () => {
    const pool = await createDatabase("guard_between");
    await add20AfterSecondFile(pool, "public");
    const warn = vi.spyOn(console, "warn");

    await migrate({ pool });

    expect(await appliedMigrations(pool, "public")).toEqual([FILES[0], FILES[1], "100_test.sql"]);
    expect(guardLines(warn, "public")).toHaveLength(1);
  });

  it("stops migrateAllSchemas() before the next file", async () => {
    const pool = await createDatabase("guard_between_tenant");
    await migrate({ pool });
    await createTenantSchema(pool);
    await add20AfterSecondFile(pool, TENANT_SCHEMA);
    const warn = vi.spyOn(console, "warn");

    const result = await migrateAllSchemas({ pool });

    expect(result).toEqual({ succeeded: [TENANT_SCHEMA], failed: [] });
    expect(await appliedMigrations(pool, TENANT_SCHEMA)).toEqual([FILES[0], FILES[1], "100_test.sql"]);
    expect(guardLines(warn, TENANT_SCHEMA)).toHaveLength(1);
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
    await pool.query("CREATE TABLE public.tenants (id int)");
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

  it("lets migrate() apply each 1.x migration when the highest name is below 100", async () => {
    await pool.query("DELETE FROM public._migrations");
    await pool.query("INSERT INTO public._migrations (name) VALUES ('99_x.sql')");
    await migrate({ pool });
    expect(await appliedMigrations(pool, "public")).toEqual([...FILES, "99_x.sql"].sort());
  });
});
