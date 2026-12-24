import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { migrate } from "@stratum-hq/lib";
import { lockLegacySwitch, publishedLib1x } from "./helpers/published-1x.js";
import { readSchema } from "./helpers/schema-catalog.js";
import { APP_READ_TABLES, BASE_URL, ROLE_PREFIX, controlRoleName, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * The 2.0 schema: baseline.sql for a new database, and the 2.0 migration for a
 * database that the published 1.11 library migrated. Both give one schema.
 */

const OWNER = `${ROLE_PREFIX}s20_owner`;
const APP = `${ROLE_PREFIX}s20_app`;
const OUTSIDER = `${ROLE_PREFIX}s20_outsider`;
const PASSWORD = "s20_pw";

let su: pg.Client;
let control: string;
let lib1x: Awaited<ReturnType<typeof publishedLib1x>>;
const databases: string[] = [];

async function createDatabase(suffix: string): Promise<string> {
  const database = scratchDatabase(`s20_${suffix}`);
  await su.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await su.query(`CREATE DATABASE "${database}"`);
  databases.push(database);
  return database;
}

async function connect(database: string, user?: string): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: urlFor({ database, user, password: user === undefined ? undefined : PASSWORD }),
  });
  await client.connect();
  return client;
}

async function withPool<T>(
  database: string,
  fn: (pool: pg.Pool) => Promise<T>,
  opts: { user?: string; searchPath?: string; lockTimeout?: string } = {},
): Promise<T> {
  const pool = new pg.Pool({
    connectionString: urlFor({ database, user: opts.user, password: opts.user === undefined ? undefined : PASSWORD }),
    options: [
      opts.searchPath === undefined ? "" : `-c search_path=${opts.searchPath}`,
      opts.lockTimeout === undefined ? "" : `-c lock_timeout=${opts.lockTimeout}`,
    ].join(" "),
  });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

async function schemaOf(database: string): Promise<string[]> {
  const db = await connect(database);
  try {
    // The 2.0 migration keeps the extensions that a 1.x database has.
    return (await readSchema(db)).filter((line) => !line.startsWith("extension "));
  } finally {
    await db.end();
  }
}

/** A database that the published 1.11 library migrated, with the control role applied. */
async function database1x(suffix: string): Promise<string> {
  const database = await createDatabase(suffix);
  await withPool(database, async (pool) => {
    await lib1x.migrate({ pool });
    await lockLegacySwitch(pool);
  });
  return database;
}

async function newDatabase(suffix: string): Promise<string> {
  const database = await createDatabase(suffix);
  await withPool(database, (pool) => migrate({ pool }));
  return database;
}

async function relations(database: string): Promise<string[]> {
  const db = await connect(database);
  try {
    const { rows } = await db.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND c.relkind = 'r' ORDER BY 1`,
    );
    return rows.map((r) => r.name);
  } finally {
    await db.end();
  }
}

beforeAll(async () => {
  lib1x = await publishedLib1x();
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  control = await controlRoleName(su);
  for (const role of [OWNER, APP, OUTSIDER]) {
    await dropTestRole(su, role);
    await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
}, 300_000);

afterAll(async () => {
  for (const database of databases) await su.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  for (const role of [OWNER, APP, OUTSIDER]) await dropTestRole(su, role);
  await su.end();
});

describe("one schema from the baseline file and from the 2.0 migration", () => {
  it("gives the same columns, constraints, indexes, triggers, functions, policies, grants and owners", async () => {
    const fresh = await newDatabase("new");
    const upgraded = await database1x("upgraded");
    await withPool(upgraded, (pool) => migrate({ pool }));

    expect(await schemaOf(upgraded)).toEqual(await schemaOf(fresh));
  });

  it("gives the same schema to a login that is not a superuser, in a schema that is not public", async () => {
    const role = `${ROLE_PREFIX}s20_control`;
    const build = async (suffix: string, run: (pool: pg.Pool) => Promise<void>): Promise<string> => {
      const database = await createDatabase(suffix);
      const db = await connect(database);
      try {
        await db.query(`CREATE SCHEMA "Tenancy" AUTHORIZATION "${OWNER}"`);
        // 1.11 needs the extensions, which its migrations take from the search path.
        await db.query('CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"');
        await db.query(`DO $$ BEGIN CREATE ROLE "${role}" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
        await db.query(`GRANT "${role}" TO "${OWNER}" WITH INHERIT TRUE, SET TRUE`);
      } finally {
        await db.end();
      }
      await withPool(database, run, { user: OWNER, searchPath: '"Tenancy",public' });
      return database;
    };
    const fresh = await build("new_other", (pool) => migrate({ pool, controlRole: role }));
    const upgraded = await build("upgraded_other", async (pool) => {
      await lib1x.migrate({ pool, controlRole: role });
      await lockLegacySwitch(pool, "Tenancy");
      await migrate({ pool });
    });

    const schema = await schemaOf(fresh);
    expect(await schemaOf(upgraded)).toEqual(schema);
    expect(schema.filter((line) => line.startsWith("relation ") && line.includes('\\"Tenancy\\".tenants"'))).toHaveLength(1);
  });
});

describe("a new database", () => {
  it("records the name of each migration", async () => {
    const database = await newDatabase("names");
    const upgraded = await database1x("names_1x");
    await withPool(upgraded, (pool) => migrate({ pool }));
    const names = async (db: string): Promise<string[]> => {
      const client = await connect(db);
      try {
        return (await client.query<{ name: string }>("SELECT name FROM _migrations ORDER BY name")).rows.map((r) => r.name);
      } finally {
        await client.end();
      }
    };
    expect(await names(database)).toEqual(await names(upgraded));
    expect(await names(database)).toContain("100_schema_20.sql");
  });

  it("gets no extension", async () => {
    const database = await newDatabase("extensions");
    const db = await connect(database);
    try {
      const { rows } = await db.query("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'");
      expect(rows).toEqual([]);
    } finally {
      await db.end();
    }
  });

  it("gives a role without a grant no privilege on a table or a column", async () => {
    const database = await newDatabase("outsider");
    const db = await connect(database);
    try {
      const { rows } = await db.query<{ name: string; granted: boolean }>(
        `SELECT c.relname AS name,
                has_any_column_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
                  OR has_table_privilege($1, c.oid, 'DELETE, TRUNCATE, TRIGGER') AS granted
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1`,
        [OUTSIDER],
      );
      expect(rows.map((row) => row.name)).toEqual(expect.arrayContaining(["api_keys", "webhooks", "regions", "tenant_domains"]));
      expect(rows.filter((row) => row.granted)).toEqual([]);
    } finally {
      await db.end();
    }
  });

  it("takes two parallel migrate() calls", async () => {
    const database = await createDatabase("parallel");
    await withPool(database, async (first) => {
      await withPool(database, async (second) => {
        await Promise.all([migrate({ pool: first }), migrate({ pool: second })]);
      });
    });
    expect(await relations(database)).toContain("tenants");
  });

  it("gets no table from a login that cannot apply the control role", async () => {
    const database = await createDatabase("refused");
    const db = await connect(database);
    await db.query(`GRANT CREATE, USAGE ON SCHEMA public TO "${OUTSIDER}"`);
    await db.end();
    const absent = `${ROLE_PREFIX}s20_absent`;

    for (const applyControlRole of [false, true]) {
      await expect(
        withPool(database, (pool) => migrate({ pool, controlRole: absent, applyControlRole }), { user: OUTSIDER }),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await relations(database)).toEqual([]);
    }
  });
});

describe("a 1.x database", () => {
  let database: string;
  let current: string;
  let sibling: string;
  const webhooks: Record<string, string> = {};

  beforeAll(async () => {
    database = await database1x("data");
    const db = await connect(database);
    try {
      const tenant = async (slug: string): Promise<string> =>
        (
          await db.query<{ id: string }>(
            `INSERT INTO tenants (ancestry_path, name, slug) VALUES ('/', $1, $1) RETURNING id`,
            [slug],
          )
        ).rows[0].id;
      current = await tenant("current_tenant");
      sibling = await tenant("sibling_tenant");
      for (const [name, events] of Object.entries({
        both: "{tenant.purged,tenant.created}",
        only: "{tenant.purged}",
        none: "{tenant.created}",
      })) {
        webhooks[name] = (
          await db.query<{ id: string }>(
            "INSERT INTO webhooks (tenant_id, url, secret_hash, events) VALUES ($1, 'https://example.com/hook', 'x', $2) RETURNING id",
            [current, events],
          )
        ).rows[0].id;
      }
      for (const id of [current, sibling]) {
        await db.query("INSERT INTO config_entries (tenant_id, key, value, source_tenant_id) VALUES ($1, 'k', '1', $1)", [id]);
        await db.query("INSERT INTO audit_logs (actor_id, actor_type, action, resource_type, tenant_id) VALUES ('a', 'system', 'x', 'y', $1)", [id]);
      }
      await db.query(`GRANT USAGE ON SCHEMA public TO "${APP}"`);
      await db.query(`GRANT SELECT ON ${APP_READ_TABLES.join(", ")} TO "${APP}"`);
    } finally {
      await db.end();
    }
  });

  const snapshot = async (): Promise<string[]> => {
    const db = await connect(database);
    try {
      const rows = await db.query<{ row: string }>(
        `SELECT to_jsonb(w)::text AS row FROM webhooks w
         UNION ALL SELECT to_jsonb(t)::text FROM tenants t
         UNION ALL SELECT name FROM _migrations ORDER BY 1`,
      );
      return [...(await readSchema(db)), ...rows.rows.map((r) => r.row)];
    } finally {
      await db.end();
    }
  };

  it("does not change when the migration fails at its last write", async () => {
    const db = await connect(database);
    try {
      // A trigger would fail the integrity check of the preconditions.
      await db.query("ALTER TABLE _migrations ADD CONSTRAINT s20_fail CHECK (name <> '100_schema_20.sql')");
      const before = await snapshot();

      await expect(withPool(database, (pool) => migrate({ pool }))).rejects.toThrow("s20_fail");

      expect(await snapshot()).toEqual(before);
    } finally {
      await db.query("ALTER TABLE _migrations DROP CONSTRAINT IF EXISTS s20_fail");
      await db.end();
    }
  });

  it("does not change when the migration cannot get a lock in lock_timeout", async () => {
    const holder = await connect(database);
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE tenants IN ACCESS SHARE MODE");
      const before = await snapshot();

      await expect(
        withPool(database, (pool) => migrate({ pool }), { lockTimeout: "200ms" }),
      ).rejects.toMatchObject({ code: "55P03" });

      await holder.query("ROLLBACK");
      expect(await snapshot()).toEqual(before);
    } finally {
      await holder.end();
    }
  });

  it("does not change when _migrations lacks a 1.x name", async () => {
    const db = await connect(database);
    try {
      await db.query("DELETE FROM _migrations WHERE name = '035_tenant_domains.sql'");
      const before = await snapshot();

      await expect(withPool(database, (pool) => migrate({ pool }))).rejects.toThrow(
        /^\[stratum\] The 2\.0 migration changed nothing: .*035_tenant_domains\.sql/,
      );

      expect(await snapshot()).toEqual(before);
    } finally {
      await db.query("INSERT INTO _migrations (name) VALUES ('035_tenant_domains.sql') ON CONFLICT DO NOTHING");
      await db.end();
    }
  });

  describe("after the 2.0 migration", () => {
    beforeAll(async () => {
      await withPool(database, (pool) => migrate({ pool }));
      // A second run changes nothing.
      await withPool(database, (pool) => migrate({ pool }));
    });

    async function query<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
      const db = await connect(database);
      try {
        return (await db.query<T>(sql, params)).rows;
      } finally {
        await db.end();
      }
    }

    it("has no legacy switch and no policy or function that reads app.bypass_rls", async () => {
      expect(await query("SELECT 1 FROM pg_policies WHERE concat(qual, with_check) ~ 'bypass'")).toEqual([]);
      expect(
        await query("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosrc ~ 'bypass_rls|legacy'"),
      ).toEqual([]);
      expect(
        await query("SELECT to_regclass('stratum_security') AS t, to_regproc('stratum_legacy_bypass') AS f"),
      ).toEqual([{ t: null, f: null }]);
    });

    it("shows the application login only the rows of its tenant, also with app.bypass_rls on", async () => {
      const app = await connect(database, APP);
      try {
        await app.query("SELECT set_config('app.current_tenant_id', $1, false)", [current]);
        await app.query("SET app.bypass_rls = 'on'");
        for (const table of APP_READ_TABLES) {
          const column = table === "tenants" ? "id" : "tenant_id";
          if (table === "webhook_deliveries" || table === "principal_roles") {
            expect((await app.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
            continue;
          }
          const { rows } = await app.query<{ id: string }>(`SELECT ${column} AS id FROM ${table}`);
          expect(rows.filter((r) => r.id !== current), table).toEqual([]);
        }
        expect((await app.query("SELECT 1 FROM tenants")).rows).toHaveLength(1);
        expect((await app.query("SELECT 1 FROM config_entries")).rows).toHaveLength(1);
        await app.query("SELECT set_config('app.current_tenant_id', $1, false)", [sibling]);
        expect((await app.query<{ id: string }>("SELECT id FROM tenants")).rows).toEqual([{ id: sibling }]);
      } finally {
        await app.end();
      }
    });

    it("refers to ltree and uuid_generate_v4 in no default, trigger, function, index or column", async () => {
      const db = await connect(database);
      try {
        // Without the extensions filter, the objects of ltree itself would match.
        const stratum = (await readSchema(db)).filter((line) => !line.startsWith("extension "));
        expect(stratum.filter((line) => /ltree|uuid_generate/.test(line))).toEqual([]);
      } finally {
        await db.end();
      }
    });

    it("keeps the extensions", async () => {
      expect(
        await query("SELECT extname FROM pg_extension WHERE extname IN ('ltree', 'uuid-ossp') ORDER BY 1"),
      ).toEqual([{ extname: "ltree" }, { extname: "uuid-ossp" }]);
    });

    it("removes the event tenant.purged from each webhook, and stops a webhook with no other event", async () => {
      const rows = await query<{ id: string; events: string[]; active: boolean; touched: boolean }>(
        "SELECT id, events, active, updated_at <> created_at AS touched FROM webhooks",
      );
      const by = (name: string) => rows.find((r) => r.id === webhooks[name]);
      expect(by("both")).toMatchObject({ events: ["tenant.created"], active: true, touched: false });
      expect(by("only")).toMatchObject({ events: [], active: false, touched: false });
      expect(by("none")).toMatchObject({ events: ["tenant.created"], active: true, touched: false });
    });

    it("serves a 1.11 process that has an adminPool", async () => {
      await withPool(database, async (pool) => {
        const admin = new pg.Pool({ connectionString: urlFor({ database }) });
        await admin.query(`GRANT "${control}" TO "${OWNER}" WITH INHERIT TRUE, SET TRUE`);
        await admin.end();
        await withPool(
          database,
          async (adminPool) => {
            const stratum = new lib1x.Stratum({ pool, adminPool });
            const tenant = await stratum.createTenant({ name: "old", slug: "old_process" });
            await stratum.setConfig(tenant.id, "k", { value: 1 });
            const key = await stratum.createApiKey(tenant.id, "old");
            expect((await stratum.resolveConfig(tenant.id)).k.value).toBe(1);
            expect(await stratum.validateApiKey(key.plaintext_key)).not.toBeNull();
          },
          { user: OWNER },
        );
      }, { user: APP });
    });
  });
});

describe("a schema with a tenants table that Stratum did not create", () => {
  it("does not change", async () => {
    const database = await createDatabase("foreign");
    const db = await connect(database);
    await db.query("CREATE TABLE tenants (id int)");
    await db.end();

    await expect(withPool(database, (pool) => migrate({ pool }))).rejects.toThrow(
      "The table tenants exists, but Stratum did not create it",
    );
    expect(await relations(database)).toEqual(["tenants"]);
  });
});
