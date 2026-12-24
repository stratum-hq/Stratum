import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { bootstrapRolesSql, migrate } from "@stratum-hq/lib";
import { STARTING_POINTS, restoreStoredDatabase, type StartingPoint } from "./helpers/upgrade-fixtures.js";
import { readSchema } from "./helpers/schema-catalog.js";
import { publishedCli1x, publishedLib1x, rolesAndLock1x } from "./helpers/published-1x.js";
import { BASE_URL, ROLE_PREFIX, controlRoleName, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * A stored database goes to 2.0 as an operator takes it: migrate() of the
 * published 1.11 library on the application login, then `db roles` and
 * `db lock` of the published CLI, then migrate() of 2.0 on the admin login.
 */

const ADMIN = `${ROLE_PREFIX}up_admin`;
const APP = `${ROLE_PREFIX}up_app`;
const PASSWORD = "up_pw";

/** The extensions of 1.x, which the 2.0 migration keeps and a new database does not have. */
const KEPT_EXTENSIONS = ["ltree", "uuid-ossp"];

/** The rows of each table. */
type Rows = Record<string, Record<string, unknown>[]>;

let su: pg.Client;
let lib1x: Awaited<ReturnType<typeof publishedLib1x>>;
let cli1x: string;
let newSchema: string[];
let newMigrations: string[];
const databases: string[] = [];

const login = (database: string, user: string) => urlFor({ database, user, password: PASSWORD });

async function createDatabase(suffix: string): Promise<string> {
  const database = scratchDatabase(suffix);
  await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.query(`CREATE DATABASE "${database}"`);
  databases.push(database);
  return database;
}

async function connect(database: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: urlFor({ database }) });
  await client.connect();
  return client;
}

async function withPool<T>(connectionString: string, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

/** The schema without the two extensions that the 2.0 migration keeps. */
async function schemaOf(db: pg.Client): Promise<string[]> {
  return (await readSchema(db)).filter(
    (line) => !KEPT_EXTENSIONS.some((name) => line.startsWith(`extension {"name":"${name}"`)),
  );
}

/** Create the control role of `point` and make the admin login a member. */
async function grantControlRole(point?: StartingPoint): Promise<string> {
  const control = point?.controlRole ?? (await controlRoleName(su));
  await su.query(`DO $$ BEGIN CREATE ROLE "${control}" NOLOGIN;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
  await su.query(`GRANT "${control}" TO "${ADMIN}" WITH INHERIT TRUE, SET TRUE`);
  return control;
}

/** A new 2.0 database with the same role model as an upgraded one. */
async function newDatabase(suffix: string, control: string): Promise<string> {
  const database = await createDatabase(suffix);
  await withPool(urlFor({ database }), (pool) => pool.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${control}"`));
  await withPool(login(database, ADMIN), (pool) => migrate({ pool, controlRole: control }));
  await withPool(urlFor({ database }), (pool) =>
    pool.query(bootstrapRolesSql({ controlRole: control, adminRole: ADMIN, appRole: APP })),
  );
  return database;
}

/**
 * Give the application login each table and function of public that the restore
 * gave to the superuser: a 1.x install has one login, which owns them.
 */
async function giveToApplicationLogin(database: string): Promise<void> {
  await withPool(urlFor({ database }), async (pool) => {
    const { rows } = await pool.query<{ sql: string }>(
      `SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename, $1::text) AS sql
         FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user
       UNION ALL
       SELECT format('ALTER FUNCTION %s OWNER TO %I', p.oid::regprocedure, $1::text)
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND pg_get_userbyid(p.proowner) = current_user
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
      [APP],
    );
    for (const row of rows) await pool.query(row.sql);
    await pool.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${APP}"`);
  });
}

/** Bring a restored 1.x database to the state that the 2.0 migration needs. */
async function prepareWith111(database: string, control: string): Promise<void> {
  await giveToApplicationLogin(database);
  await withPool(login(database, APP), (pool) => lib1x.migrate({ pool, controlRole: control }));
  rolesAndLock1x(cli1x, {
    superuserUrl: urlFor({ database }),
    adminUrl: login(database, ADMIN),
    control,
    adminRole: ADMIN,
    appRole: APP,
  });
}

async function appliedMigrations(db: pg.Client): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>("SELECT name FROM _migrations ORDER BY name");
  return rows.map((r) => r.name);
}

/** The rows of each table of public, with their keys and rows in a stable order. */
async function readRows(db: pg.Client): Promise<Rows> {
  const { rows: tables } = await db.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const rows: Rows = {};
  for (const { name } of tables) {
    const result = await db.query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(t) AS row FROM public."${name}" t ORDER BY to_jsonb(t)::text`,
    );
    rows[name] = result.rows.map((r) => r.row);
  }
  return rows;
}

const sorted = (rows: Record<string, unknown>[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

/** Apply to the rows of a 1.11 database the changes that the 2.0 migration can make. */
function expectedRows(before: Rows): Record<string, string[]> {
  const expected: Record<string, string[]> = {};
  for (const [table, rows] of Object.entries(before)) {
    if (table === "stratum_security") continue;
    expected[table] = sorted(
      rows.map((row) => {
        if (table === "tenants") {
          const { ancestry_ltree: _removed, ...kept } = row;
          return kept;
        }
        if (table === "webhooks") {
          const events = (row.events as string[]).filter((e) => e !== "tenant.purged");
          const onlyPurged = events.length === 0 && (row.events as string[]).length > 0;
          return { ...row, events, active: onlyPurged ? false : row.active };
        }
        return row;
      }),
    );
  }
  return expected;
}

/** Add webhooks with the event that 2.0 removes, one with another event and one without. */
async function addPurgedWebhooks(db: pg.Client): Promise<void> {
  await db.query(
    `INSERT INTO webhooks (tenant_id, url, secret_hash, events, created_at, updated_at)
     SELECT t.id, 'https://example.com/purged', 'invented-webhook-value', e.events::text[], '2026-01-01', '2026-01-01'
       FROM (SELECT id FROM tenants WHERE parent_id IS NULL LIMIT 1) t,
            (VALUES ('{tenant.purged,tenant.created}'), ('{tenant.purged}')) e(events)`,
  );
}

beforeAll(async () => {
  lib1x = await publishedLib1x();
  cli1x = await publishedCli1x();
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  for (const role of [APP, ADMIN]) {
    await dropTestRole(su, role);
    await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  const database = await newDatabase("upgrade_new", await grantControlRole());
  const db = await connect(database);
  try {
    newSchema = await schemaOf(db);
    newMigrations = await appliedMigrations(db);
  } finally {
    await db.end();
  }
}, 600_000);

afterAll(async () => {
  for (const database of databases) await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  for (const role of [APP, ADMIN]) await dropTestRole(su, role);
  await su.end();
}, 120_000);

describe("comparison of two schemas", () => {
  it("reports a missing index", async () => {
    const database = await newDatabase("upgrade_no_index", await grantControlRole());
    const db = await connect(database);
    try {
      await db.query("DROP INDEX public.idx_tenant_ancestry_path_prefix");
      const schema = await schemaOf(db);
      const missing = newSchema.filter((line) => !schema.includes(line));
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain("idx_tenant_ancestry_path_prefix");
    } finally {
      await db.end();
    }
  });
});

describe.each(STARTING_POINTS)("upgrade from $name", (point) => {
  let db: pg.Client;
  let stored: Rows;
  let before: Rows;

  beforeAll(async () => {
    const database = await createDatabase(`upgrade_from_${point.name.replace(/\W/g, "_")}`);
    await restoreStoredDatabase(point, urlFor({ database }));
    db = await connect(database);
    stored = await readRows(db);
    await prepareWith111(database, await grantControlRole(point));
    await addPurgedWebhooks(db);
    before = await readRows(db);
    await withPool(login(database, ADMIN), (pool) => migrate({ pool }));
  }, 120_000);

  afterAll(async () => {
    await db?.end();
  });

  it("gives the schema of a new database", async () => {
    expect(await schemaOf(db)).toEqual(newSchema);
  });

  it("records each migration name of a new database", async () => {
    const expected = [...newMigrations, ...(point.oldMigrationName ? [point.oldMigrationName] : [])];
    expect(await appliedMigrations(db)).toEqual(expected.sort());
  });

  it("keeps each extension", async () => {
    const { rows } = await db.query<{ name: string }>(
      "SELECT extname AS name FROM pg_extension WHERE extname = ANY ($1) ORDER BY 1",
      [KEPT_EXTENSIONS],
    );
    expect(rows.map((r) => r.name)).toEqual(KEPT_EXTENSIONS);
  });

  it("keeps each row of each table of the 1.11 database", async () => {
    const after = await readRows(db);
    const { _migrations: names, ...tables } = Object.fromEntries(
      Object.entries(after).map(([table, rows]) => [table, sorted(rows)]),
    );
    const { _migrations: namesBefore, ...expected } = expectedRows(before);
    expect(tables).toEqual(expected);
    // The 2.0 migration adds its own name, and changes no other one.
    expect(names.filter((row) => !row.includes('"100_schema_20.sql"'))).toEqual(namesBefore);
  });

  it("keeps each stored row through 1.11 and 2.0", async () => {
    const after = await readRows(db);
    // 2.0 removes this table and this column.
    for (const [table, rows] of Object.entries(stored)) {
      if (table === "stratum_security") continue;
      const columns = Object.keys(rows[0]).filter((column) => column !== "ancestry_ltree");
      // Later releases add columns, so only the stored ones are compared.
      const only = (row: Record<string, unknown>) => JSON.stringify(columns.map((column) => row[column]));
      expect(after[table].map(only), table).toEqual(expect.arrayContaining(rows.map(only)));
    }
  });
});
