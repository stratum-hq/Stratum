import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Sequelize, QueryTypes } from "sequelize";
import { Stratum, runScopedJob, stratumPolicyDrift, withPinnedSearchPath } from "@stratum-hq/lib";
import { TenantNotFoundError } from "@stratum-hq/core";
import {
  createTenantPool,
  SchemaRawAdapter,
  drizzleWithTenant,
  prismaWithTenant,
  sequelizeWithTenantScope,
  setSchemaSearchPath,
  withRlsBypass,
  withTenantContext,
} from "@stratum-hq/db-adapters";
import { getPool, closePool, runMigrations, cleanTestData } from "./helpers/db.js";
import { APP_READ_TABLES, BASE_URL, ROLE_PREFIX } from "./helpers/role-model.js";
import { PrismaStandIn } from "./helpers/prisma-standin.js";

/**
 * Tenant isolation through PgBouncer with pool_mode = transaction and a pool of
 * one server connection, so that every client shares one PostgreSQL session.
 * The setup is in packages/integration-tests/pgbouncer/.
 *
 * PGBOUNCER_URL is the database of DATABASE_URL through PgBouncer, with the same
 * superuser. Without it, the tests are skipped. Fixtures and migrations use
 * DATABASE_URL, the direct connection.
 */
const POOLER_URL = process.env.PGBOUNCER_URL;

const APP_ROLE = `${ROLE_PREFIX}pooler_app`;
const ADMIN_ROLE = `${ROLE_PREFIX}pooler_admin`;
const PASSWORD = "pooler_pw";
const TENANT_A = "0a0a0a0a-0000-4000-8000-0000000000fa";
const TENANT_B = "0b0b0b0b-0000-4000-8000-0000000000fb";

function poolerUrl(role: string): string {
  const u = new URL(POOLER_URL!);
  u.username = role;
  u.password = PASSWORD;
  return u.toString();
}

/** Runs `fn` with a connected client, and always closes the client. */
async function withPgClient<T>(config: pg.ClientConfig, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(config);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** The isolation rule without a tenant context: the application login reads no row. */
async function expectNoRowsWithoutContext(client: pg.Client): Promise<void> {
  const res = await client.query("SELECT name FROM pooler_item");
  expect(res.rows).toEqual([]);
}

/** Polls until `condition` is true, for at most 5 seconds. */
async function waitUntil(what: string, condition: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A statement of the application login that returns no row on a session without
 * a context. It returns a row for each tenant row that the login can read, and
 * for each context setting that the session keeps. It names each table with its
 * schema, so that a changed search_path gives a row and not an error.
 */
const CONTEXT_PROBE = `
  SELECT 'item ' || name AS leak FROM public.pooler_item
  UNION ALL SELECT 'widget ' || name FROM pooler_prisma.widget
  UNION ALL SELECT 'tenant ' || slug FROM public.tenants
  UNION ALL SELECT 'config ' || key FROM public.config_entries
  UNION ALL SELECT 'table pooler_note' WHERE pg_catalog.to_regclass('pooler_note') IS NOT NULL
  UNION ALL SELECT 'setting search_path' FROM pg_catalog.pg_settings
    WHERE name = 'search_path' AND setting IS DISTINCT FROM reset_val
  UNION ALL SELECT 'setting ' || s
    FROM pg_catalog.unnest(ARRAY['app.current_tenant_id', 'app.tenant_scope', 'app.bypass_rls']) AS s
    WHERE NULLIF(pg_catalog.current_setting(s, true), '') IS NOT NULL`;

/** Alternates the two tenants on many concurrent reads: each read sees its own rows only. */
async function expectEachTenantSeesOwnRows(read: (tenantId: string) => Promise<string[]>): Promise<void> {
  const tenants = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? TENANT_A : TENANT_B));
  const results = await Promise.all(tenants.map((tenantId) => read(tenantId)));
  expect(results).toEqual(tenants.map((t) => [t === TENANT_A ? "a-seed" : "b-seed"]));
}

const names = (rows: unknown[]) => (rows as { name: string }[]).map((r) => r.name);

describe.skipIf(!POOLER_URL)("tenant isolation through PgBouncer in transaction mode", () => {
  let admin: pg.Pool;
  let appPool: pg.Pool;
  let pgbouncer: pg.Client;

  /** The clients of the application login that wait for its server connection. */
  async function waitingAppClients(): Promise<number> {
    const pools = await pgbouncer.query<{ user: string; cl_waiting: string }>("SHOW POOLS");
    return pools.rows.filter((r) => r.user === APP_ROLE).reduce((sum, r) => sum + Number(r.cl_waiting), 0);
  }

  /**
   * Checks that a second client, without a context, gets no row of
   * CONTEXT_PROBE during and after `call`.
   *
   * A lock on `table` holds `call` inside its transaction. The second client
   * then sends the probe, and PgBouncer puts it in the queue for the only server
   * connection. After the release of the lock, `call` commits, and the queued
   * statement runs next. It runs before each statement that an adapter sends
   * after COMMIT, such as a RESET that would remove the value.
   *
   * @returns the result of `call`.
   */
  async function expectNoContextDuringAndAfter<T>(table: string, call: () => Promise<T>): Promise<T> {
    return withPgClient({ connectionString: poolerUrl(APP_ROLE) }, async (observer) => {
      const lock = await admin.connect();
      let running: Promise<T> | undefined;
      try {
        await lock.query("BEGIN");
        await lock.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        running = call();
        running.catch(() => {});
        await waitUntil("the call waits for the lock", async () => {
          const res = await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND state = 'active' AND wait_event_type = 'Lock'",
            [APP_ROLE],
          );
          return res.rows.length === 1;
        });
        const during = observer.query(CONTEXT_PROBE);
        during.catch(() => {});
        await waitUntil("the second client is in the queue", async () => (await waitingAppClients()) === 1);
        await lock.query("COMMIT");
        const result = await running;
        expect((await during).rows, "a second client during the call").toEqual([]);
        expect((await observer.query(CONTEXT_PROBE)).rows, "a second client after the call").toEqual([]);
        return result;
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
        await running?.catch(() => {});
        // A value that stayed on the shared session must not fail the next test.
        await observer.query(
          "RESET app.current_tenant_id; RESET app.tenant_scope; RESET app.bypass_rls; RESET search_path",
        );
      }
    });
  }

  /** Runs `fn` with two root tenants in the registry, as fixtures of the superuser. */
  async function withTwoTenants(fn: (firstId: string) => Promise<void>): Promise<void> {
    const res = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug, ancestry_path)
       VALUES ('p1', 'pooler_t1', 'pooler_t1'), ('p2', 'pooler_t2', 'pooler_t2') RETURNING id`,
    );
    try {
      await fn(res.rows[0].id);
    } finally {
      await admin.query("DELETE FROM tenants WHERE id = ANY($1)", [res.rows.map((r) => r.id)]);
    }
  }

  async function dropFixtures(): Promise<void> {
    await admin.query("DROP TABLE IF EXISTS public.pooler_item");
    for (const schema of ["tenant_pooler_a", "tenant_pooler_b", "pooler_prisma"]) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
    for (const role of [APP_ROLE, ADMIN_ROLE]) {
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.rows.length === 0) continue;
      // PgBouncer keeps its server connection open. A role of the same name
      // that a later run creates must not get this session.
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [role]);
      await admin.query(`DROP OWNED BY "${role}"`);
      await admin.query(`DROP ROLE "${role}"`);
    }
  }

  beforeAll(async () => {
    if (new URL(POOLER_URL!).pathname !== new URL(BASE_URL).pathname) {
      throw new Error("PGBOUNCER_URL and DATABASE_URL must name the same database");
    }
    await runMigrations();
    admin = getPool();
    await dropFixtures();

    const db = new URL(BASE_URL).pathname.slice(1);
    const control = await admin.query<{ role: string }>(
      `SELECT DISTINCT r::text AS role FROM pg_policies p, unnest(p.roles) r
        WHERE p.policyname = 'stratum_control_plane'`,
    );
    for (const role of [APP_ROLE, ADMIN_ROLE]) {
      await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    }
    await admin.query(`GRANT "${control.rows[0].role}" TO "${ADMIN_ROLE}" WITH INHERIT TRUE, SET TRUE`);
    await admin.query(`GRANT CREATE ON DATABASE "${db}" TO "${ADMIN_ROLE}"`);
    await admin.query(`GRANT SELECT ON ${APP_READ_TABLES.join(", ")} TO "${APP_ROLE}"`);

    await admin.query(`
      CREATE TABLE public.pooler_item (id serial PRIMARY KEY, name text NOT NULL, tenant_id uuid NOT NULL);
      ALTER TABLE public.pooler_item ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.pooler_item FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON public.pooler_item
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
      GRANT SELECT, INSERT ON public.pooler_item TO "${APP_ROLE}";
      GRANT USAGE ON SEQUENCE public.pooler_item_id_seq TO "${APP_ROLE}";
      INSERT INTO public.pooler_item (name, tenant_id)
        VALUES ('a-seed', '${TENANT_A}'), ('b-seed', '${TENANT_B}');
    `);
    for (const [schema, name] of [["tenant_pooler_a", "a-seed"], ["tenant_pooler_b", "b-seed"]]) {
      await admin.query(`
        CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.pooler_note (name text NOT NULL);
        INSERT INTO ${schema}.pooler_note VALUES ('${name}');
        GRANT USAGE ON SCHEMA ${schema} TO "${APP_ROLE}";
        GRANT SELECT ON ${schema}.pooler_note TO "${APP_ROLE}";
      `);
    }
    await admin.query(`
      CREATE SCHEMA pooler_prisma;
      CREATE TABLE pooler_prisma.widget (id serial PRIMARY KEY, name text NOT NULL, tenant_id uuid);
      ALTER TABLE pooler_prisma.widget ENABLE ROW LEVEL SECURITY;
      ALTER TABLE pooler_prisma.widget FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON pooler_prisma.widget
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
      GRANT USAGE ON SCHEMA pooler_prisma TO "${APP_ROLE}";
      GRANT SELECT ON pooler_prisma.widget TO "${APP_ROLE}";
      INSERT INTO pooler_prisma.widget (name, tenant_id)
        VALUES ('a-seed', '${TENANT_A}'), ('b-seed', '${TENANT_B}');
    `);

    appPool = new pg.Pool({ connectionString: poolerUrl(APP_ROLE), max: 4 });

    const consoleUrl = new URL(POOLER_URL!);
    consoleUrl.pathname = "/pgbouncer";
    pgbouncer = new pg.Client({ connectionString: consoleUrl.toString() });
    await pgbouncer.connect();
  });

  afterAll(async () => {
    await appPool?.end();
    await pgbouncer?.end();
    if (admin) await dropFixtures();
    await closePool();
  });

  it("runs PgBouncer 1.26.2 or later in transaction mode with one server connection", async () => {
    const config = await pgbouncer.query<{ key: string; value: string }>("SHOW CONFIG");
    const value = (key: string) => config.rows.find((r) => r.key === key)?.value;
    expect(value("pool_mode")).toBe("transaction");
    expect(value("default_pool_size")).toBe("1");

    const version = await pgbouncer.query<{ version: string }>("SHOW VERSION");
    const [major, minor, patch] = version.rows[0].version.match(/\d+/g)!.map(Number);
    expect(major * 1_000_000 + minor * 1_000 + patch).toBeGreaterThanOrEqual(1_026_002);
  });

  it("gives two open clients the same PostgreSQL session", async () => {
    const connectionString = poolerUrl(APP_ROLE);
    await withPgClient({ connectionString }, (one) =>
      withPgClient({ connectionString }, async (two) => {
        const pid = async (c: pg.Client) => (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        expect(await pid(two)).toBe(await pid(one));
      }),
    );
  });

  it("RawAdapter keeps each tenant to its own rows", async () => {
    await expectEachTenantSeesOwnRows(async (tenantId) =>
      names((await createTenantPool(appPool, () => tenantId).query("SELECT name FROM pooler_item")).rows),
    );
    await expect(
      createTenantPool(appPool, () => TENANT_A).query(
        "INSERT INTO pooler_item (name, tenant_id) VALUES ('other', $1)",
        [TENANT_B],
      ),
    ).rejects.toThrow(/row-level security/i);
    await expectNoContextDuringAndAfter("pooler_item", () =>
      createTenantPool(appPool, () => TENANT_A).query("SELECT name FROM pooler_item"),
    );
  });

  it("withTenantContext keeps each tenant to its own rows", async () => {
    const read = (tenantId: string, scope?: "subtree") =>
      withTenantContext(
        appPool,
        tenantId,
        async (c) => names((await c.query("SELECT name FROM pooler_item")).rows),
        { scope },
      );
    await expectEachTenantSeesOwnRows(read);
    await expectNoContextDuringAndAfter("pooler_item", () => read(TENANT_A));
    await expectNoContextDuringAndAfter("pooler_item", () => read(TENANT_A, "subtree"));
  });

  it("drizzleWithTenant keeps each tenant to its own rows", async () => {
    const read = async (tenantId: string) => {
      const db = drizzleWithTenant(drizzle(appPool), () => tenantId, appPool);
      const res = (await db.execute(sql`SELECT name FROM pooler_item`)) as { rows: unknown[] };
      return names(res.rows);
    };
    await expectEachTenantSeesOwnRows(read);
    await expectNoContextDuringAndAfter("pooler_item", () => read(TENANT_A));
  });

  it("sequelizeWithTenantScope keeps each tenant to its own rows", async () => {
    const sequelize = new Sequelize(poolerUrl(APP_ROLE), { dialect: "postgres", logging: false, pool: { max: 3 } });
    try {
      const read = async (tenantId: string) => {
        const scoped = sequelizeWithTenantScope(sequelize as never, () => tenantId, appPool);
        return names((await scoped.query("SELECT name FROM pooler_item", { type: QueryTypes.SELECT })) as unknown[]);
      };
      await expectEachTenantSeesOwnRows(read);
      await expectNoContextDuringAndAfter("pooler_item", () => read(TENANT_A));
    } finally {
      await sequelize.close();
    }
  });

  it("prismaWithTenant keeps each tenant to its own rows", async () => {
    const prisma = new PrismaStandIn({ datasources: { db: { url: `${poolerUrl(APP_ROLE)}?schema=pooler_prisma` } } });
    try {
      const read = async (tenantId: string) => {
        const db = prismaWithTenant(prisma as never, () => tenantId, appPool) as unknown as PrismaStandIn;
        return names((await db.widget.findMany()) as unknown[]);
      };
      await expectEachTenantSeesOwnRows(read);
      await expectNoContextDuringAndAfter("pooler_prisma.widget", () => read(TENANT_A));
    } finally {
      await prisma.$disconnect();
    }
  });

  it.each(["callback", "array"])("prismaWithTenant keeps the context in the %s form of $transaction", async (form) => {
    const prisma = new PrismaStandIn({ datasources: { db: { url: `${poolerUrl(APP_ROLE)}?schema=pooler_prisma` } } });
    try {
      const db = prismaWithTenant(prisma as never, () => TENANT_A, appPool) as unknown as {
        widget: { findMany(): PromiseLike<unknown[]> };
        $transaction(arg: unknown): Promise<unknown>;
      };
      const rows = await expectNoContextDuringAndAfter("pooler_prisma.widget", async () => {
        if (form === "array") return ((await db.$transaction([db.widget.findMany()])) as unknown[][])[0];
        return (await db.$transaction((tx: typeof db) => tx.widget.findMany())) as unknown[];
      });
      expect(names(rows)).toEqual(["a-seed"]);
    } finally {
      await prisma.$disconnect();
    }
  });

  it("SchemaRawAdapter keeps each tenant to its own schema", async () => {
    const read = async (tenantId: string) => {
      const slug = tenantId === TENANT_A ? "pooler_a" : "pooler_b";
      return names((await new SchemaRawAdapter(appPool).query(slug, "SELECT name FROM pooler_note")).rows);
    };
    await expectEachTenantSeesOwnRows(read);
    // On PostgreSQL 18 and later, PgBouncer 1.26 also keeps the search_path of
    // each client apart, so only an older server can show a leak here.
    await expectNoContextDuringAndAfter("tenant_pooler_a.pooler_note", () => read(TENANT_A));
  });

  it("setSchemaSearchPath keeps the search_path in the transaction", async () => {
    const rows = await expectNoContextDuringAndAfter("tenant_pooler_a.pooler_note", async () => {
      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        await setSchemaSearchPath(client, "pooler_a");
        const res = await client.query("SELECT name FROM pooler_note");
        await client.query("COMMIT");
        return res.rows;
      } finally {
        client.release();
      }
    });
    expect(names(rows)).toEqual(["a-seed"]);
  });

  it("withRlsBypass keeps the bypass setting in its transaction, and it gives no access", async () => {
    await withTwoTenants(async () => {
      const rows = await expectNoContextDuringAndAfter("public.tenants", () =>
        withRlsBypass(appPool, async (c) => (await c.query("SELECT slug AS name FROM tenants ORDER BY slug")).rows),
      );
      // A 2.0 schema has no legacy path, so the setting admits no row to this login.
      expect(rows).toEqual([]);
    });
  });

  it("the library without adminPool keeps the bypass setting in its transaction, and it gives no access", async () => {
    await withTwoTenants(async (firstId) => {
      const stratum = new Stratum({ pool: appPool });
      const error = await expectNoContextDuringAndAfter("public.tenants", () =>
        stratum.getTenant(firstId).catch((e: unknown) => e),
      );
      expect(error).toBeInstanceOf(TenantNotFoundError);
    });
  });

  it("withPinnedSearchPath keeps the search_path in its transaction", async () => {
    await expectNoContextDuringAndAfter("public.pooler_item", () =>
      withPinnedSearchPath(appPool, (c) => c.query("SELECT count(*) FROM public.pooler_item")),
    );
  });

  it("stratumPolicyDrift keeps the search_path in its transaction", async () => {
    const issues = await expectNoContextDuringAndAfter("public.tenants", () => stratumPolicyDrift(appPool));
    expect(issues).toEqual([]);
  });

  it("the library with adminPool keeps the tenant trees apart", async () => {
    const adminPool = new pg.Pool({ connectionString: poolerUrl(ADMIN_ROLE), max: 4 });
    try {
      const stratum = new Stratum({ pool: appPool, adminPool, enforceRls: true });
      await stratum.initialize();
      const [a, b] = await Promise.all(
        ["a", "b"].map((s) => stratum.createTenant({ name: s, slug: `pooler_lib_${s}` })),
      );
      const child = await stratum.createTenant({ name: "a1", slug: "pooler_lib_a1", parent_id: a.id });
      await stratum.setConfig(a.id, "brand", { value: "acme", locked: false, sensitive: false });
      await stratum.setConfig(b.id, "brand", { value: "bolt", locked: false, sensitive: false });

      const [childConfig, otherConfig, descendants] = await Promise.all([
        stratum.resolveConfig(child.id),
        stratum.resolveConfig(b.id),
        stratum.getDescendants(a.id),
      ]);
      expect(childConfig.brand?.value).toBe("acme");
      expect(otherConfig.brand?.value).toBe("bolt");
      expect(descendants.map((t) => t.id)).toEqual([child.id]);

      // The tenant-scoped path of the library runs on the application login.
      const owners = (tenantId: string) =>
        runScopedJob(appPool, tenantId, async (c) =>
          (await c.query<{ tenant_id: string }>("SELECT tenant_id FROM config_entries")).rows.map((r) => r.tenant_id),
        );
      expect(await Promise.all([owners(a.id), owners(b.id), owners(child.id)])).toEqual([[a.id], [b.id], []]);
      // The library sets no tenant context on the adminPool login, so only the
      // application login can keep one.
      await expectNoContextDuringAndAfter("public.config_entries", () => owners(a.id));
    } finally {
      await adminPool.end();
      await cleanTestData();
    }
  });

  it("a SET for the session reaches another client, so the isolation check fails", async () => {
    const connectionString = poolerUrl(APP_ROLE);
    await withPgClient({ connectionString }, (one) =>
      withPgClient({ connectionString }, async (two) => {
        await expectNoRowsWithoutContext(two);
        await one.query(`SET app.current_tenant_id = '${TENANT_A}'`);
        try {
          await expect(expectNoRowsWithoutContext(two)).rejects.toThrow();
          expect(names((await two.query("SELECT name FROM pooler_item")).rows)).toEqual(["a-seed"]);
        } finally {
          await one.query("RESET app.current_tenant_id");
        }
        await expectNoRowsWithoutContext(two);
      }),
    );
  });

  it.each([
    ["options", { options: `-c app.current_tenant_id=${TENANT_A}` }, " in options: app.current_tenant_id"],
    ["statement_timeout", { statement_timeout: 5000 }, ": statement_timeout"],
  ])("refuses the startup parameter %s", async (_parameter, config, message) => {
    await expect(
      withPgClient({ connectionString: poolerUrl(APP_ROLE), ...config }, async () => {}),
    ).rejects.toThrow(`unsupported startup parameter${message}`);
  });
});
