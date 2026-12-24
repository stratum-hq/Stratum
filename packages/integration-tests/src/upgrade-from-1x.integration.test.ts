import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { migrate } from "@stratum-hq/lib";
import { STARTING_POINTS, restoreStoredDatabase } from "./helpers/upgrade-fixtures.js";
import { readSchema } from "./helpers/schema-catalog.js";
import { lockLegacySwitch, publishedLib1x } from "./helpers/published-1x.js";
import { BASE_URL, scratchDatabase, urlFor } from "./helpers/role-model.js";

/** A stored database goes through the published 1.11 release, then to 2.0. */

/** The rows of each table. Each row has only the columns that `columns` names. */
type Rows = Record<string, string[]>;

let su: pg.Client;
let newSchema: string[];
let newMigrations: string[];
const databases: string[] = [];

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

/** Bring a stored 1.x database to 1.11. */
async function migrateTo111(database: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: urlFor({ database }) });
  try {
    await (await publishedLib1x()).migrate({ pool });
    await lockLegacySwitch(pool);
  } finally {
    await pool.end();
  }
}

/** The schema without the extensions, which the 2.0 migration keeps in a 1.x database. */
async function schemaOf(db: pg.Client): Promise<string[]> {
  return (await readSchema(db)).filter((line) => !line.startsWith("extension "));
}

async function migrateDatabase(database: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: urlFor({ database }) });
  try {
    await migrate({ pool });
  } finally {
    await pool.end();
  }
}

async function appliedMigrations(db: pg.Client): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>("SELECT name FROM _migrations ORDER BY name");
  return rows.map((r) => r.name);
}

async function columnsByTable(db: pg.Client): Promise<Record<string, string[]>> {
  const { rows } = await db.query<{ table: string; columns: string[] }>(
    `SELECT table_name AS table, array_agg(column_name::text ORDER BY column_name) AS columns
       FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_name`,
  );
  return Object.fromEntries(rows.map((r) => [r.table, r.columns]));
}

async function readRows(db: pg.Client, columns: Record<string, string[]>): Promise<Rows> {
  const rows: Rows = {};
  for (const [table, names] of Object.entries(columns)) {
    const list = names.map((n) => `"${n}"`).join(", ");
    const result = await db.query<{ row: string }>(
      `SELECT to_jsonb(r)::text AS row FROM (SELECT ${list} FROM public."${table}") r`,
    );
    rows[table] = result.rows.map((r) => r.row);
  }
  return rows;
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  const database = await createDatabase("upgrade_new");
  await migrateDatabase(database);
  const db = await connect(database);
  try {
    newSchema = await schemaOf(db);
    newMigrations = await appliedMigrations(db);
  } finally {
    await db.end();
  }
});

afterAll(async () => {
  for (const database of databases) await su.query(`DROP DATABASE IF EXISTS "${database}"`);
  await su.end();
});

describe("comparison of two schemas", () => {
  it("reports a missing index", async () => {
    const database = await createDatabase("upgrade_no_index");
    await migrateDatabase(database);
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
  let rowsBefore: Rows;
  let columnsBefore: Record<string, string[]>;

  beforeAll(async () => {
    const database = await createDatabase(`upgrade_from_${point.name.replace(/\W/g, "_")}`);
    await restoreStoredDatabase(point, urlFor({ database }));
    db = await connect(database);
    columnsBefore = await columnsByTable(db);
    // 2.0 removes this table and this column.
    delete columnsBefore.stratum_security;
    columnsBefore.tenants = columnsBefore.tenants.filter((c) => c !== "ancestry_ltree");
    rowsBefore = await readRows(db, columnsBefore);
    await migrateTo111(database);
    await migrateDatabase(database);
  });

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

  it("keeps each stored row", async () => {
    const rowsAfter = await readRows(db, columnsBefore);
    for (const [table, rows] of Object.entries(rowsBefore)) {
      expect(rowsAfter[table], table).toEqual(expect.arrayContaining(rows));
    }
  });
});
