import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { getDatabaseName, tenantSchemaName } from "@stratum-hq/db-adapters";
import { ROLE_PREFIX, dropTestRole, urlFor } from "./helpers/role-model.js";

/**
 * Runs the Prisma helpers of @stratum-hq/db-adapters with real generated
 * Prisma 7 clients against real Postgres: the first 7 release and the latest
 * one. The clients connect through PrismaPg from @prisma/adapter-pg. Each
 * tenant must reach only its own schema, its own database, or its own rows.
 * Raw SQL has no schema name, so it must reach the schema of the tenant even
 * when the settings of the login name `public`, which has a table of the same
 * name.
 *
 * PGBOUNCER_URL is the database of DATABASE_URL through PgBouncer in
 * transaction mode (see pgbouncer/). Without it, the pooler tests are skipped.
 *
 * Each Prisma version installs in a temporary project, so the test needs
 * network access to the npm registry. A child process in that project runs the
 * workspace build of @stratum-hq/db-adapters and prints what each tenant client
 * saw. Databases and roles are cluster-wide, so every name carries the test
 * prefix.
 */

const BASE_URL =
  process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";
const PACKAGES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DB_ADAPTERS = path.join(PACKAGES_DIR, "db-adapters/dist/index.js");
const PREFIX = ROLE_PREFIX.replace(/[^a-z0-9_]/g, "");
const POOLER_URL = process.env.PGBOUNCER_URL;
const TENANT_A = "0a0a0a0a-0000-4000-8000-00000000000a";
const TENANT_B = "0b0b0b0b-0000-4000-8000-00000000000b";

// The first 7 release and the latest 7 release. `id` names the test objects.
const VERSIONS = ["7.0.0", "7"].map((version, i) => ({
  id: `p7${"ab"[i]}`,
  version,
  packages: [`prisma@${version}`, `@prisma/client@${version}`, `@prisma/adapter-pg@${version}`],
}));

const ORDERS_TABLE = "CREATE TABLE orders (id text PRIMARY KEY, tenant_id text NOT NULL)";

// Prisma 7 reads the connection URL from prisma.config.ts, not from the schema.
const SCHEMA_FILE = `generator client {
  provider = "prisma-client-js"
  output   = "./client"
}

datasource db {
  provider = "postgresql"
}

model Order {
  id       String @id @default(uuid())
  tenantId String @map("tenant_id")

  @@map("orders")
}
`;

// The application code under test.
const CHECK = `
const { PrismaClient } = require("./client");
const { SchemaPrismaAdapter, DatabasePrismaAdapter, prismaWithTenant } = require(process.env.DB_ADAPTERS);
const { PrismaPg } = require("@prisma/adapter-pg");
const [mode, url, a, b] = process.argv.slice(2);

function rlsClient(url) {
  const parsed = new URL(url);
  const schema = parsed.searchParams.get("schema");
  parsed.searchParams.delete("schema");
  parsed.searchParams.set("options", "-c search_path=" + schema);
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: parsed.toString() }, { schema }) });
}

async function useTenants(getClient, tenantOf) {
  await getClient(a).order.create({ data: { tenantId: tenantOf(a) } });
  await getClient(b).order.create({ data: { tenantId: tenantOf(b) } });
  const seen = {};
  for (const slug of [a, b]) seen[slug] = (await getClient(slug).order.findMany()).map((o) => o.tenantId);
  return seen;
}

/** Returns the login of each tenant client, and whether row-level security can bind it. */
async function logins(getClient) {
  const seen = [];
  for (const slug of [a, b]) {
    const [role] = await getClient(slug).$queryRaw\`SELECT current_user::text AS name, rolsuper, rolbypassrls
      FROM pg_roles WHERE rolname = current_user\`;
    seen.push(role.name, String(role.rolsuper), String(role.rolbypassrls));
  }
  return seen;
}

/**
 * Runs each form of raw SQL with a tenant client, and returns what it saw.
 * The statements name no schema. "outer" adds a statement of the client itself
 * inside the callback of its $transaction, which needs a second connection.
 */
async function rawUse(db, slug, outer) {
  const insert = (on, id) => on.$executeRaw\`INSERT INTO orders (id, tenant_id) VALUES (\${slug + id}, \${slug})\`;
  const read = async (query) =>
    (await query).map((r) => r.id.replace(slug, "") + (r.tenant_id === slug ? "" : " of " + r.tenant_id)).sort();
  const all = (on) => on.$queryRaw\`SELECT id, tenant_id FROM orders\`;

  await insert(db, "-plain");
  await db.$executeRawUnsafe("INSERT INTO orders (id, tenant_id) VALUES ($1, $2)", slug + "-unsafe", slug);
  await db.$transaction([insert(db, "-array")], { isolationLevel: "Serializable" });
  await db.$transaction(async (tx) => {
    await insert(tx, "-callback");
    if (outer) await insert(db, "-outer");
  });
  await db.$transaction(async (tx) => {
    await insert(tx, "-aborted");
    throw new Error("abort");
  }).catch((err) => {
    if (err.message !== "abort") throw err;
  });

  const [, inArray] = await db.$transaction([db.order.count(), all(db)]);
  // An extension of the application applies inside $transaction too.
  const operations = [];
  const extended = db.$extends({
    query: {
      $allOperations({ operation, args, query }) {
        operations.push(operation);
        return query(args);
      },
    },
  });
  const inCallback = await extended.$transaction((tx) => all(tx));
  const [setting] = await db.$queryRaw\`SELECT current_setting('search_path') AS path\`;
  return {
    path: setting.path,
    plain: await read(all(db)),
    unsafe: await read(db.$queryRawUnsafe("SELECT id, tenant_id FROM orders")),
    array: await read(inArray),
    callback: await read(inCallback),
    extension: operations,
  };
}

async function main() {
  const options = { driverAdapter: PrismaPg };
  let seen;
  if (mode === "legacy") {
    // The Prisma 5 and 6 form, as a caller without types can write it.
    // a is a schema slug and b is a database slug.
    seen = {};
    const attempts = {
      schema: () => new SchemaPrismaAdapter(PrismaClient, url).getClient(a),
      database: () => new DatabasePrismaAdapter({}, PrismaClient, url).getClient(b),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      try {
        const client = attempt();
        await client.order.create({ data: { tenantId: "legacy" } });
        seen[name] = ["no error"];
      } catch (err) {
        seen[name] = [String(err.message).split("\\n")[0]];
      }
    }
  } else if (mode === "schema") {
    const adapter = new SchemaPrismaAdapter(PrismaClient, url, options);
    seen = await useTenants((s) => adapter.getClient(s), (s) => s);
    seen.logins = await logins((s) => adapter.getClient(s));
    await adapter.disconnectAll();
  } else if (mode === "raw-schema" || mode === "raw-database") {
    const adapter = mode === "raw-schema"
      ? new SchemaPrismaAdapter(PrismaClient, url, options)
      : new DatabasePrismaAdapter({}, PrismaClient, url, options);
    const outer = process.env.OUTER === "true";
    const [seenA, seenB] = await Promise.all([a, b].map((s) => rawUse(adapter.getClient(s), s, outer)));
    // Many statements of the two tenants at the same time.
    const slugs = Array.from({ length: 20 }, (_, i) => (i % 2 ? b : a));
    const owners = await Promise.all(slugs.map(async (s) =>
      (await adapter.getClient(s).$queryRaw\`SELECT DISTINCT tenant_id FROM orders\`).map((r) => r.tenant_id).join()));
    seen = { [a]: seenA, [b]: seenB, mixed: owners.filter((owner, i) => owner !== slugs[i]) };
    await adapter.disconnectAll();
  } else if (mode === "database") {
    const adapter = new DatabasePrismaAdapter({}, PrismaClient, url, options);
    seen = await useTenants((s) => adapter.getClient(s), (s) => s);
    seen.logins = await logins((s) => adapter.getClient(s));
    await adapter.disconnectAll();
  } else if (mode === "transactions") {
    // a is the tenant, and b is the tenant that owns the seed row.
    const prisma = rlsClient(url);
    const db = prismaWithTenant(prisma, () => a, {});
    const ids = async () => (await db.order.findMany({ orderBy: { id: "asc" } })).map((o) => o.id);
    const order = (id, tenantId = a) => ({ data: { id, tenantId } });
    const fails = (promise) => promise.then(() => { throw new Error("did not fail"); }, () => {});
    seen = { before: await ids() };
    await fails(db.$transaction(async (tx) => {
      await tx.order.create(order("t1"));
      throw new Error("abort");
    }));
    seen.callbackAborted = await ids();
    await fails(db.$transaction([db.order.create(order("t2")), db.order.create(order("t2"))]));
    seen.arrayFailed = await ids();
    await fails(db.$transaction([db.order.create(order("t3")), db.order.create(order("t4", b))]));
    seen.otherTenant = await ids();
    const batch = await db.$transaction([
      db.order.create(order("t5")),
      db.order.count(),
      db.$queryRaw\`SELECT id FROM orders WHERE id = \${"t5"}\`,
      db.$queryRawUnsafe("SELECT id FROM orders WHERE id = $1", "b-seed"),
    ]);
    seen.arrayResults = [batch[0].id, String(batch[1]), ...batch[2].map((r) => r.id), ...batch[3].map((r) => r.id)];
    seen.callbackResults = await db.$transaction(async (tx) => {
      await tx.order.create(order("t6"));
      return (await tx.order.findMany({ orderBy: { id: "asc" } })).map((o) => o.id);
    });
    seen.after = await ids();
    await prisma.$disconnect();
  } else {
    // "rls": a and b are tenant IDs, and url names the schema of the RLS table.
    const prisma = rlsClient(url);
    const clients = { [a]: prismaWithTenant(prisma, () => a, {}), [b]: prismaWithTenant(prisma, () => b, {}) };
    seen = await useTenants((t) => clients[t], (t) => t);
    await prisma.$disconnect();
  }
  console.log("SEEN " + JSON.stringify(seen));
}

main().catch((err) => {
  console.error(err);
  console.error(JSON.stringify(err.meta));
  process.exit(1);
});
`;

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", env });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status})\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

let tmp: string;
let admin: pg.Client;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-prisma-versions-"));
  admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
});

afterAll(async () => {
  await admin?.end();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

for (const { id, version, packages } of VERSIONS) {
  describe(`Prisma ${version}`, () => {
    let dir: string;
    const schemaSlugs = [`${PREFIX}${id}_sa`, `${PREFIX}${id}_sb`];
    const dbSlugs = [`${PREFIX}${id}_da`, `${PREFIX}${id}_db`];
    const rlsSchema = `${PREFIX}${id}_rls`;
    const appRole = `${PREFIX}${id}_app`;
    // The login of the schema and database adapters.
    const tenantRole = `${PREFIX}${id}_tenant`;
    const tenantUrl = urlFor({ user: tenantRole, password: "tenant_pw" });
    const tenantLogins = [tenantRole, "false", "false", tenantRole, "false", "false"];

    function check(
      mode: string,
      url: string,
      a: string,
      b: string,
      env: NodeJS.ProcessEnv = {},
    ): Record<string, string[]> {
      const out = run("node", ["check.cjs", mode, url, a, b], dir, {
        ...process.env,
        DATABASE_URL: BASE_URL,
        DB_ADAPTERS,
        ...env,
      });
      const line = out.split("\n").find((l) => l.startsWith("SEEN "));
      if (!line) throw new Error(`no result from the Prisma ${version} check:\n${out}`);
      return JSON.parse(line.slice(5)) as Record<string, string[]>;
    }

    /** Every setting of the URL that names another schema than the tenant schema. */
    function withPublicSettings(base: string, schema: string): string {
      const url = new URL(base);
      url.searchParams.set("schema", schema);
      url.searchParams.set("search_path", "public");
      url.searchParams.set("options", "-c search_path=public");
      return url.toString();
    }

    /** The base URL of a tenant client, on the login without SUPERUSER. */
    function loginUrl(server: string): string {
      const url = new URL(server);
      url.username = tenantRole;
      url.password = "tenant_pw";
      return url.toString();
    }

    /** What `rawUse` returns for a tenant that reaches only its own table. */
    function rawResult(path: string, outer: boolean) {
      const ids = ["-array", "-callback", ...(outer ? ["-outer"] : []), "-plain", "-unsafe"];
      return { path, plain: ids, unsafe: ids, array: ids, callback: ids, extension: ["$executeRaw", "$queryRaw"] };
    }

    /** Runs raw SQL of two tenants on a server, and checks each table. */
    async function expectRawUseStaysWithTheTenant(server: string, outer: boolean): Promise<void> {
      const env = { PGOPTIONS: "-c search_path=public", OUTER: String(outer) };
      const count = async (client: pg.Client, table: string) =>
        (await client.query(`SELECT DISTINCT tenant_id FROM ${table}`)).rows.map((r) => r.tenant_id);

      const [a, b] = schemaSlugs;
      for (const slug of schemaSlugs) await admin.query(`TRUNCATE "${tenantSchemaName(slug)}".orders`);
      const url = withPublicSettings(loginUrl(server), "public");
      expect(check("raw-schema", url, a, b, env)).toEqual({
        [a]: rawResult(tenantSchemaName(a), outer),
        [b]: rawResult(tenantSchemaName(b), outer),
        mixed: [],
      });
      for (const slug of schemaSlugs) {
        expect(await count(admin, `"${tenantSchemaName(slug)}".orders`)).toEqual([slug]);
      }
      expect(await count(admin, "public.orders")).toEqual(["public"]);

      // DatabasePrismaAdapter with the `schema` parameter in the base URL.
      const [c, d] = dbSlugs;
      const clients = [];
      for (const slug of dbSlugs) {
        const client = new pg.Client({ connectionString: urlFor({ database: getDatabaseName(slug) }) });
        await client.connect();
        await client.query("TRUNCATE app.orders, public.orders");
        await client.query("INSERT INTO public.orders VALUES ('public-seed', 'public')");
        clients.push(client);
      }
      try {
        expect(check("raw-database", withPublicSettings(loginUrl(server), "app"), c, d, env)).toEqual({
          [c]: rawResult("app", outer),
          [d]: rawResult("app", outer),
          mixed: [],
        });
        for (const [i, slug] of dbSlugs.entries()) {
          expect(await count(clients[i], "app.orders")).toEqual([slug]);
          expect(await count(clients[i], "public.orders")).toEqual(["public"]);
        }
      } finally {
        for (const client of clients) await client.end();
      }
    }

    async function dropFixtures(): Promise<void> {
      for (const slug of schemaSlugs) {
        await admin.query(`DROP SCHEMA IF EXISTS "${tenantSchemaName(slug)}" CASCADE`);
      }
      for (const slug of dbSlugs) {
        await admin.query(`DROP DATABASE IF EXISTS "${getDatabaseName(slug)}" WITH (FORCE)`);
      }
      await admin.query(`DROP SCHEMA IF EXISTS "${rlsSchema}" CASCADE`);
      await admin.query("DROP TABLE IF EXISTS public.orders");
      await dropTestRole(admin, appRole);
      await dropTestRole(admin, tenantRole);
    }

    beforeAll(async () => {
      dir = path.join(tmp, id);
      fs.mkdirSync(dir);
      run("npm", ["init", "-y"], dir);
      run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...packages], dir);
      fs.writeFileSync(path.join(dir, "schema.prisma"), SCHEMA_FILE);
      run("npx", ["prisma", "generate", "--schema", "schema.prisma"], dir, {
        ...process.env,
        DATABASE_URL: BASE_URL,
      });
      fs.writeFileSync(path.join(dir, "check.cjs"), CHECK);

      await dropFixtures();
      // A superuser bypasses grants and row-level security, so the tenant
      // clients connect as a login without those attributes.
      await admin.query(`CREATE ROLE "${tenantRole}" LOGIN PASSWORD 'tenant_pw' NOSUPERUSER NOBYPASSRLS`);
      // A table of the same name in `public`, which the login can also use. Each
      // setting of the login names `public`.
      await admin.query(ORDERS_TABLE.replace("orders", "public.orders"));
      await admin.query("INSERT INTO public.orders VALUES ('public-seed', 'public')");
      await admin.query(`GRANT SELECT, INSERT ON public.orders TO "${tenantRole}"`);
      await admin.query(`ALTER ROLE "${tenantRole}" SET search_path = public`);
      for (const slug of schemaSlugs) {
        const schema = tenantSchemaName(slug);
        await admin.query(`CREATE SCHEMA "${schema}"`);
        await admin.query(ORDERS_TABLE.replace("orders", `"${schema}".orders`));
        await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${tenantRole}"`);
        await admin.query(`GRANT SELECT, INSERT ON "${schema}".orders TO "${tenantRole}"`);
      }
      for (const slug of dbSlugs) {
        const db = getDatabaseName(slug);
        await admin.query(`CREATE DATABASE "${db}"`);
        const tenantDb = new pg.Client({ connectionString: urlFor({ database: db }) });
        await tenantDb.connect();
        await tenantDb.query(ORDERS_TABLE);
        await tenantDb.query(`GRANT SELECT, INSERT ON orders TO "${tenantRole}"`);
        await tenantDb.query("CREATE SCHEMA app");
        await tenantDb.query(ORDERS_TABLE.replace("orders", "app.orders"));
        await tenantDb.query(`GRANT USAGE ON SCHEMA app TO "${tenantRole}"`);
        await tenantDb.query(`GRANT SELECT, INSERT ON app.orders TO "${tenantRole}"`);
        await tenantDb.end();
      }
    }, 300_000);

    afterAll(async () => {
      await dropFixtures();
    });

    it("routes two tenants to two schemas with SchemaPrismaAdapter", async () => {
      const [a, b] = schemaSlugs;
      const seen = check("schema", tenantUrl, a, b);
      expect(seen).toEqual({ [a]: [a], [b]: [b], logins: tenantLogins });
      for (const slug of schemaSlugs) {
        const r = await admin.query(`SELECT tenant_id FROM "${tenantSchemaName(slug)}".orders`);
        expect(r.rows.map((row) => row.tenant_id)).toEqual([slug]);
      }
    });

    it("routes two tenants to two databases with DatabasePrismaAdapter", async () => {
      const [a, b] = dbSlugs;
      const seen = check("database", tenantUrl, a, b);
      expect(seen).toEqual({ [a]: [a], [b]: [b], logins: tenantLogins });
      for (const slug of dbSlugs) {
        const tenantDb = new pg.Client({ connectionString: urlFor({ database: getDatabaseName(slug) }) });
        await tenantDb.connect();
        const r = await tenantDb.query("SELECT tenant_id FROM orders");
        await tenantDb.end();
        expect(r.rows.map((row) => row.tenant_id)).toEqual([slug]);
      }
    });

    it("runs raw SQL of each tenant client in the tenant schema", async () => {
      await expectRawUseStaysWithTheTenant(BASE_URL, true);
    });

    it.skipIf(!POOLER_URL)("runs raw SQL in the tenant schema through PgBouncer in transaction mode", async () => {
      // PgBouncer has one server connection for each login and database.
      await expectRawUseStaysWithTheTenant(POOLER_URL!, false);
    });

    it("refuses the datasource URL form with an error that names the driverAdapter option", async () => {
      const countRows = async () => {
        let n = 0;
        for (const slug of schemaSlugs) {
          const r = await admin.query(`SELECT count(*)::int AS n FROM "${tenantSchemaName(slug)}".orders`);
          n += r.rows[0].n;
        }
        for (const slug of dbSlugs) {
          const tenantDb = new pg.Client({ connectionString: urlFor({ database: getDatabaseName(slug) }) });
          await tenantDb.connect();
          const r = await tenantDb.query("SELECT count(*)::int AS n FROM orders");
          await tenantDb.end();
          n += r.rows[0].n;
        }
        return n;
      };
      const before = await countRows();
      const seen = check("legacy", BASE_URL, schemaSlugs[0], dbSlugs[0]);
      expect(seen.schema[0]).toMatch(/driverAdapter/);
      expect(seen.database[0]).toMatch(/driverAdapter/);
      expect(await countRows()).toBe(before);
    });

    it("limits each tenant to its own rows with prismaWithTenant under RLS", async () => {
      // A superuser bypasses RLS, so the client connects as a login role without it.
      await admin.query(`CREATE ROLE "${appRole}" LOGIN PASSWORD 'app_pw' NOSUPERUSER NOBYPASSRLS`);
      await admin.query(`CREATE SCHEMA "${rlsSchema}"`);
      await admin.query(ORDERS_TABLE.replace("orders", `"${rlsSchema}".orders`));
      await admin.query(`ALTER TABLE "${rlsSchema}".orders ENABLE ROW LEVEL SECURITY`);
      await admin.query(`ALTER TABLE "${rlsSchema}".orders FORCE ROW LEVEL SECURITY`);
      await admin.query(
        `CREATE POLICY tenant_isolation ON "${rlsSchema}".orders
         USING (tenant_id = current_setting('app.current_tenant_id', true))`,
      );
      await admin.query(`GRANT USAGE ON SCHEMA "${rlsSchema}" TO "${appRole}"`);
      await admin.query(`GRANT SELECT, INSERT ON "${rlsSchema}".orders TO "${appRole}"`);
      await admin.query(
        `INSERT INTO "${rlsSchema}".orders (id, tenant_id) VALUES ('a-seed', $1), ('b-seed', $2)`,
        [TENANT_A, TENANT_B],
      );

      const url = new URL(urlFor({ user: appRole, password: "app_pw" }));
      url.searchParams.set("schema", rlsSchema);
      const seen = check("rls", url.toString(), TENANT_A, TENANT_B);
      expect(seen).toEqual({ [TENANT_A]: [TENANT_A, TENANT_A], [TENANT_B]: [TENANT_B, TENANT_B] });

      // Both forms of $transaction are one transaction of the tenant.
      await admin.query(`DELETE FROM "${rlsSchema}".orders WHERE id NOT IN ('a-seed', 'b-seed')`);
      expect(check("transactions", url.toString(), TENANT_A, TENANT_B)).toEqual({
        before: ["a-seed"],
        callbackAborted: ["a-seed"],
        arrayFailed: ["a-seed"],
        otherTenant: ["a-seed"],
        arrayResults: ["t5", "2", "t5"],
        callbackResults: ["a-seed", "t5", "t6"],
        after: ["a-seed", "t5", "t6"],
      });
    });
  });
}
