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
 * Runs the Prisma helpers of @stratum-hq/db-adapters with real generated Prisma
 * clients against real Postgres: Prisma 6 with the datasource URL, and Prisma 6
 * and Prisma 7 with PrismaPg from @prisma/adapter-pg as the driver adapter.
 * Each tenant must reach only its own schema, its own database, or its own rows.
 * Raw SQL has no schema name, so it must reach the schema of the tenant even
 * when the settings of the login name `public`, which has a table of the same
 * name.
 *
 * PGBOUNCER_URL is the database of DATABASE_URL through PgBouncer in
 * transaction mode (see pgbouncer/). Without it, the pooler tests are skipped.
 *
 * Each Prisma version installs in a temporary project, so the test needs
 * network access to the npm registry. Prisma 6 also downloads its query
 * engine. A child process in that project runs the workspace build of
 * @stratum-hq/db-adapters and prints what each tenant client saw. Databases and
 * roles are cluster-wide, so every name carries the test prefix.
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

// `id` names the test objects. `driverAdapter` selects the form of the adapters.
const VERSIONS = [
  { id: "p6u", major: 6, version: "6.19.3", driverAdapter: false },
  { id: "p6a", major: 6, version: "6.19.3", driverAdapter: true },
  { id: "p7", major: 7, version: "7.10.0", driverAdapter: true },
].map((v) => ({
  ...v,
  packages: ["prisma", "@prisma/client", ...(v.driverAdapter ? ["@prisma/adapter-pg"] : [])].map(
    (name) => `${name}@${v.version}`,
  ),
}));

const ORDERS_TABLE = "CREATE TABLE orders (id text PRIMARY KEY, tenant_id text NOT NULL)";

function schemaFile(major: number): string {
  // Prisma 7 reads the connection URL from prisma.config.ts, not from the schema.
  const url = major >= 7 ? "" : '\n  url      = env("DATABASE_URL")';
  return `generator client {
  provider = "prisma-client-js"
  output   = "./client"
}

datasource db {
  provider = "postgresql"${url}
}

model Order {
  id       String @id @default(uuid())
  tenantId String @map("tenant_id")

  @@map("orders")
}

model Tag {
  name String @id @db.Citext

  @@map("tags")
}
`;
}

// The application code under test.
const CHECK = `
const { PrismaClient } = require("./client");
const { SchemaPrismaAdapter, DatabasePrismaAdapter, prismaWithTenant } = require(process.env.DB_ADAPTERS);
const PrismaPg = process.env.DRIVER_ADAPTER === "true" ? require("@prisma/adapter-pg").PrismaPg : undefined;
const [mode, url, a, b] = process.argv.slice(2);

function rlsClient(url) {
  const parsed = new URL(url);
  const schema = parsed.searchParams.get("schema");
  if (!PrismaPg) return new PrismaClient({ datasources: { db: { url } } });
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

/**
 * Runs what an application can do around a statement of a tenant client, and
 * returns what each form saw. The base client is one that the adapter does not
 * make, for the errors and their codes.
 */
async function behavior(url, a, b, concurrency) {
  const adapter = new SchemaPrismaAdapter(PrismaClient, url, { driverAdapter: PrismaPg });
  const db = adapter.getClient(a);
  const other = adapter.getClient(b);
  const base = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }, { schema: "tenant_" + a }) });
  const rows = async (query) => [...new Set((await query).map((r) => r.tenant_id))].join();
  const all = (on) => on.$queryRaw\`SELECT tenant_id FROM orders\`;
  const forms = async (on) => [
    await rows(all(on)),
    await rows(on.$transaction((tx) => all(tx))),
    await rows(on.$transaction([all(on)]).then(([r]) => r)),
  ];
  const seen = {};

  // No time limit of a Prisma transaction applies to a statement.
  await db.$executeRaw\`SELECT pg_sleep(6)\`;
  await db.$transaction([db.$executeRaw\`SELECT pg_sleep(6)\`]);
  const many = await Promise.allSettled(Array.from({ length: concurrency }, () => db.$executeRaw\`SELECT pg_sleep(1)\`));
  seen.failedOfConcurrent = many.filter((r) => r.status === "rejected").map((r) => r.reason.code);

  // Extensions of the application do not see or change the statements of the adapter.
  seen.noop = await forms(db.$extends({ query: { $executeRaw: () => 0 } }));
  seen.throwing = await forms(db.$extends({ query: { $executeRaw: () => { throw new Error("read only"); } } }));
  const cached = db.$extends({ query: { $queryRaw: () => [{ tenant_id: "cached" }] } });
  seen.answered = [await rows(all(cached)), await rows(all(db))];

  const scoped = prismaWithTenant(db, () => "tid", {});
  const context = (on) => on.$queryRaw\`SELECT current_setting('app.current_tenant_id', true) || ' ' || current_schema() AS tenant_id\`;
  seen.withTenant = [
    await rows(context(scoped)),
    await rows(scoped.$transaction((tx) => context(tx))),
    await rows(scoped.$transaction([context(scoped)]).then(([r]) => r)),
    String(await scoped.order.count()),
  ];

  // A statement of one tenant client inside $transaction of another.
  seen.crossClient = await Promise.all((await db.$transaction([all(other)])).map(rows));
  seen.mixedClients = await Promise.all((await db.$transaction([all(db), all(other)])).map(rows));

  const insert = (on, id) => on.$executeRawUnsafe(\`INSERT INTO "tenant_\${a}".orders VALUES ('\${id}', '\${a}')\`);
  await insert(db, "dup");
  const failures = {
    missingTable: (c) => c.$queryRawUnsafe("SELECT * FROM nope"),
    unique: (c) => insert(c, "dup"),
    model: (c) => c.order.create({ data: { id: "dup", tenantId: a } }),
    timeout: (c) => c.$executeRawUnsafe("SET LOCAL statement_timeout = 100; SELECT pg_sleep(1)"),
    array: (c) => c.$transaction([insert(c, "atomic-array"), insert(c, "dup")]),
    callback: (c) => c.$transaction(async (tx) => {
      await insert(tx, "atomic-callback");
      await tx.$queryRawUnsafe("SELECT * FROM nope");
    }),
  };
  const failure = async (run) => {
    try {
      await run();
    } catch (err) {
      return JSON.stringify([err.code, err.meta]);
    }
    return "no error";
  };
  seen.codes = [];
  seen.errorsThatDiffer = [];
  for (const [name, run] of Object.entries(failures)) {
    const [expected, actual] = [await failure(() => run(base)), await failure(() => run(db))];
    seen.codes.push(name + " " + JSON.parse(actual)[0]);
    if (actual !== expected) seen.errorsThatDiffer.push(name, expected, actual);
  }

  // More failures than the pool has connections, then as many statements.
  const runs = Object.values(failures).filter((run) => run !== failures.timeout);
  await Promise.all(Array.from({ length: 30 }, (_, i) => failure(() => runs[i % runs.length](db))));
  const after = await Promise.all(Array.from({ length: 30 }, () => rows(all(db))));
  seen.afterFailures = [...new Set(after)];
  const [sessions] = await db.$queryRaw\`SELECT count(*) FILTER (WHERE state LIKE 'idle in%')::int AS stuck,
    count(*)::int AS total FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()\`;
  seen.sessions = [String(sessions.stuck), String(sessions.total <= 30)];
  seen.atomic = (await db.$queryRaw\`SELECT id FROM orders WHERE id LIKE 'atomic%'\`).map((r) => r.id);

  // A trigger of a model write resolves its names in the tenant schema.
  await db.order.create({ data: { id: "trigger", tenantId: a } });

  await Promise.all([adapter.disconnectAll(), base.$disconnect()]);
  return seen;
}

const withName = (url, name) => {
  const parsed = new URL(url);
  parsed.searchParams.set("application_name", name);
  return parsed.toString();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs statements that reach the client time limit, then more statements. */
async function timeouts(url, a) {
  const limited = new URL(url);
  limited.searchParams.set("query_timeout", "500");
  const adapter = new SchemaPrismaAdapter(PrismaClient, limited.toString(), { driverAdapter: PrismaPg });
  const db = adapter.getClient(a);
  const insert = (id, seconds) => db.$executeRawUnsafe(
    \`INSERT INTO orders (id, tenant_id) SELECT '\${id}', '\${a}' FROM pg_sleep(\${seconds})\`);
  const seen = { errors: [] };
  // The ROLLBACK reaches the time limit too after 1.5 seconds, and not after 0.8.
  for (const [id, seconds] of [["slow", 1.5], ["late", 0.8]]) {
    await insert(id, seconds).catch((err) => seen.errors.push(err.message));
    await insert(id + "-next", 0);
    await sleep(1500);
  }
  const [sessions] = await db.$queryRaw\`SELECT count(*) FILTER (WHERE state LIKE 'idle in%')::int AS stuck
    FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()\`;
  seen.stuck = [String(sessions.stuck)];
  await adapter.disconnectAll();
  return seen;
}

/** Runs a driver adapter whose classes hold their state in #private members. */
async function privateMembers(url, a) {
  class Connection {
    #inner;
    provider = "postgres";
    adapterName = "private";
    constructor(inner) { this.#inner = inner; }
    queryRaw(query) { return this.#inner.queryRaw(query); }
    executeRaw(query) { return this.#inner.executeRaw(query); }
    startTransaction(level) { return this.#inner.startTransaction(level); }
    executeScript(script) { return this.#inner.executeScript(script); }
    getConnectionInfo() { return this.#inner.getConnectionInfo(); }
    dispose() { return this.#inner.dispose(); }
  }
  class Factory {
    #factory;
    provider = "postgres";
    adapterName = "private";
    constructor(config, options) { this.#factory = new PrismaPg(config, options); }
    async connect() { return new Connection(await this.#factory.connect()); }
  }
  const adapter = new SchemaPrismaAdapter(PrismaClient, withName(url, "stratum_private"), { driverAdapter: Factory });
  const db = adapter.getClient(a);
  const [row] = await db.$queryRaw\`SELECT current_schema()::text AS schema\`;
  await db.$disconnect();
  await sleep(500);
  const other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  const [open] = await other.$queryRaw\`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE application_name = 'stratum_private'\`;
  await other.$disconnect();
  return { schema: [row.schema], open: [String(open.n)] };
}

/** Ends the server connections of a tenant client while it runs statements. */
async function lostConnections(url, a) {
  const { Client } = require("pg");
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const adapter = new SchemaPrismaAdapter(PrismaClient, withName(url, "stratum_lost"), { driverAdapter: PrismaPg });
  const db = adapter.getClient(a);
  let done = false;
  const terminate = (async () => {
    while (!done) {
      await sleep(7);
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'stratum_lost'");
    }
  })();
  let failed = 0;
  for (let round = 0; round < 100; round++) {
    await Promise.all(Array.from({ length: 10 }, () => db.$queryRaw\`SELECT 1\`.catch(() => failed++)));
  }
  done = true;
  await terminate;
  // The pool needs a moment to remove a connection that ended while it was idle.
  await sleep(500);
  const [row] = await db.$queryRaw\`SELECT current_schema()::text AS schema\`;
  await adapter.disconnectAll();
  await admin.end();
  return { schema: [row.schema], someFailed: [String(failed > 0)] };
}

/** Fails when the promise does not settle, for example because a pool has no connection left. */
const settled = (promise) => Promise.race([promise, new Promise((_, reject) =>
  setTimeout(() => reject(new Error("did not settle")), 5000).unref())]);

const stuckSessions = async (db) => (await db.$queryRaw\`SELECT count(*) FILTER (WHERE state LIKE 'idle in%')::int AS n
  FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()\`)[0].n;

/**
 * Lets Prisma end transactions whose statement reached the client time limit,
 * in both forms of $transaction. The ROLLBACK of Prisma can reach the limit too.
 */
async function ended(url, a, direct) {
  const limited = new URL(url);
  limited.searchParams.set("query_timeout", "500");
  const adapter = new SchemaPrismaAdapter(PrismaClient, limited.toString(), { driverAdapter: PrismaPg });
  const db = adapter.getClient(a);
  const insert = (on, id) => on.$executeRawUnsafe(\`INSERT INTO orders (id, tenant_id) VALUES ('\${id}', '\${a}')\`);
  const slow = (on) => on.$queryRaw\`SELECT 1 AS x FROM pg_sleep(1)\`;
  const forms = {
    batch: (id) => db.$transaction([insert(db, id), slow(db)]),
    callback: (id) => db.$transaction(async (tx) => {
      await insert(tx, id);
      await slow(tx);
    }),
  };
  const seen = { failed: [], stuck: [], open: [] };
  for (let round = 0; round < 4; round++) {
    for (const [form, run] of Object.entries(forms)) {
      await run("failed-" + form + round).then(() => {}, () => seen.failed.push(form));
      await sleep(1200);
      await settled(insert(db, "next-" + form + round));
      seen.stuck.push(await stuckSessions(db));
    }
  }
  seen.stuck = [...new Set(seen.stuck)];
  if (direct) {
    // The pool of PrismaPg has 10 connections. Ten transactions are open at the same time.
    let open = 0;
    let release;
    const all = new Promise((resolve) => (release = resolve));
    await settled(Promise.all(Array.from({ length: 10 }, () => db.$transaction(async (tx) => {
      await tx.$queryRaw\`SELECT 1\`;
      if (++open === 10) release();
      await all;
    }))));
    seen.open = [open];
  }
  await adapter.disconnectAll();
  return seen;
}

/** Ends transactions in each normal way, and returns the server connections that were used. */
async function normalEnds(url, a) {
  const adapter = new SchemaPrismaAdapter(PrismaClient, url, { driverAdapter: PrismaPg });
  const db = adapter.getClient(a);
  const one = (on) => on.$queryRaw\`SELECT pg_backend_pid() AS pid\`;
  const pids = new Set();
  const seen = { failures: [] };
  const ends = {
    commit: () => db.$transaction((tx) => one(tx)),
    abort: () => db.$transaction(async (tx) => {
      await one(tx);
      throw new Error("abort");
    }),
    batch: () => db.$transaction([one(db), one(db)]),
    // The deferred constraint of the table fails the COMMIT.
    failedCommit: () => db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("INSERT INTO dedup VALUES (1), (1)");
    }),
    timeLimit: () => db.$transaction(async (tx) => {
      await one(tx);
      await sleep(600);
      await one(tx);
    }, { timeout: 300 }),
    nested: () => db.$transaction(async (tx) => {
      if (!tx.$transaction) return;
      await tx.$transaction(async (inner) => {
        await inner.$executeRawUnsafe("INSERT INTO dedup VALUES (2)");
        throw new Error("abort");
      }).catch(() => {});
      await tx.$transaction((inner) => one(inner));
    }),
    model: () => db.order.create({ data: { tenantId: a } }),
  };
  for (let round = 0; round < 3; round++) {
    for (const [name, run] of Object.entries(ends)) {
      await settled(run()).then(() => {}, () => seen.failures.push(name));
      await sleep(100);
      for (const row of await one(db)) pids.add(row.pid);
    }
  }
  seen.failures = [...new Set(seen.failures)];
  seen.connections = pids.size;
  seen.stuck = await stuckSessions(db);
  await adapter.disconnectAll();
  return seen;
}

/**
 * Lets the time limit of callback transactions expire at about the time the
 * callback ends, while other callers use the same small pool. Returns the
 * writes that reported success.
 */
async function lateEnds(url, a, b) {
  class SmallPool extends PrismaPg {
    constructor(config, options) {
      super({ ...config, max: 2 }, options);
    }
  }
  const adapter = new SchemaPrismaAdapter(PrismaClient, url, { driverAdapter: SmallPool });
  const [db, victims] = [adapter.getClient(a), adapter.getClient(b)];
  const insert = (on, id, slug) => on.$executeRawUnsafe(\`INSERT INTO orders (id, tenant_id) VALUES ('\${id}', '\${slug}')\`);
  const end = Date.now() + 4000;
  const seen = { written: [], wrongSchema: 0, expired: 0 };
  let n = 0;
  const victim = async () => {
    while (Date.now() < end) {
      await victims.$transaction(async (tx) => {
        await insert(tx, "victim" + n++, b);
        await sleep(149 + Math.random() * 3);
        await insert(tx, "victim" + n++, b);
      }, { maxWait: 8000, timeout: 150 }).catch(() => seen.expired++);
    }
  };
  const bystander = async (i) => {
    // Half of the bystanders share the pool of the victims.
    const [on, slug] = i % 2 ? [db, a] : [victims, b];
    while (Date.now() < end) {
      const id = "bystander" + n++;
      try {
        const [row] = await on.$queryRaw\`SELECT current_schema()::text AS schema FROM pg_sleep(0.01)\`;
        if (row.schema !== "tenant_" + slug) seen.wrongSchema++;
        await insert(on, id, slug);
        seen.written.push(id);
      } catch {}
    }
  };
  await Promise.all([
    ...Array.from({ length: 6 }, victim),
    ...Array.from({ length: 12 }, (_, i) => bystander(i)),
  ]);
  await adapter.disconnectAll();
  return seen;
}

/** Runs a model query on a citext column, and a public function that names no schema. */
async function extensions(url, a, extra) {
  const options = { driverAdapter: PrismaPg, ...(extra && { extraSearchPath: ["public"] }) };
  const adapter = new SchemaPrismaAdapter(PrismaClient, url, options);
  const db = adapter.getClient(a);
  const seen = {};
  seen.tags = (await db.tag.findMany({ where: { name: "MIXEDcase" } })).map((t) => t.name);
  seen.setting = await db.$queryRaw\`SELECT public.read_setting() AS value\`.then(
    (rows) => rows[0].value, (err) => (String(err.message).includes("does not exist") ? "no such table" : err.message));
  seen.orders = (await db.$queryRaw\`SELECT DISTINCT tenant_id FROM orders\`).map((r) => r.tenant_id);
  await adapter.disconnectAll();
  return seen;
}

async function main() {
  const options = PrismaPg ? { driverAdapter: PrismaPg } : 50;
  let seen;
  if (mode === "legacy") {
    // The Prisma 5 and 6 form, as a caller without types can write it for Prisma 7.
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
  } else if (mode === "ended") {
    seen = await ended(url, a, process.env.DIRECT === "true");
  } else if (mode === "late-ends") {
    seen = await lateEnds(url, a, b);
  } else if (mode === "normal-ends") {
    seen = await normalEnds(url, a);
  } else if (mode === "extensions") {
    seen = await extensions(url, a, process.env.EXTRA === "true");
  } else if (mode === "timeouts") {
    seen = await timeouts(url, a);
  } else if (mode === "private") {
    seen = await privateMembers(url, a);
  } else if (mode === "lost") {
    seen = await lostConnections(url, a);
  } else if (mode === "behavior") {
    seen = await behavior(url, a, b, Number(process.env.CONCURRENCY));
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

for (const { id, major, version, driverAdapter, packages } of VERSIONS) {
  describe(`Prisma ${version}, ${driverAdapter ? "driverAdapter" : "datasource URL"} form`, () => {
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
        DRIVER_ADAPTER: String(driverAdapter),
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

    /** The URL with the schema, for the datasource URL form. */
    function withSchema(base: string, schema: string): string {
      const url = new URL(base);
      url.searchParams.set("schema", schema);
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
    function rawResult(schema: string, outer: boolean) {
      // The query engine of the datasource URL form sets the path with quotes.
      const path = driverAdapter ? schema : `"${schema}"`;
      const ids = ["-array", "-callback", ...(outer ? ["-outer"] : []), "-plain", "-unsafe"];
      return { path, plain: ids, unsafe: ids, array: ids, callback: ids, extension: ["$queryRaw"] };
    }

    /** Runs raw SQL of two tenants on a server, and checks each table. */
    async function expectRawUseStaysWithTheTenant(server: string, outer: boolean): Promise<void> {
      const env = { PGOPTIONS: "-c search_path=public", OUTER: String(outer) };
      const count = async (client: pg.Client, table: string) =>
        (await client.query(`SELECT DISTINCT tenant_id FROM ${table}`)).rows.map((r) => r.tenant_id);

      const [a, b] = schemaSlugs;
      for (const slug of schemaSlugs) await admin.query(`TRUNCATE "${tenantSchemaName(slug)}".orders`);
      const settings = driverAdapter ? withPublicSettings : withSchema;
      const url = settings(loginUrl(server), "public");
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
        expect(check("raw-database", settings(loginUrl(server), "app"), c, d, env)).toEqual({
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

    /** Runs `behavior` on a server, and checks the rows that a trigger wrote. */
    async function expectUnchangedClientBehavior(server: string, concurrency: number): Promise<void> {
      const [a, b] = schemaSlugs;
      for (const schema of ["public", ...schemaSlugs.map(tenantSchemaName)]) {
        await admin.query(`CREATE TABLE "${schema}".orders_log (id text)`);
        await admin.query(`GRANT INSERT ON "${schema}".orders_log TO "${tenantRole}"`);
      }
      await admin.query("TRUNCATE public.orders");
      await admin.query("INSERT INTO public.orders VALUES ('public-seed', 'public')");
      for (const slug of schemaSlugs) {
        const schema = tenantSchemaName(slug);
        await admin.query(`TRUNCATE "${schema}".orders`);
        await admin.query(`INSERT INTO "${schema}".orders VALUES ('seed', $1)`, [slug]);
      }
      // The function names its table without a schema.
      await admin.query(`CREATE FUNCTION public.log_order() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN INSERT INTO orders_log VALUES (NEW.id); RETURN NEW; END $$`);
      await admin.query(`CREATE TRIGGER log_order AFTER INSERT ON "${tenantSchemaName(a)}".orders
        FOR EACH ROW WHEN (NEW.id = 'trigger') EXECUTE FUNCTION public.log_order()`);
      try {
        const url = withPublicSettings(loginUrl(server), "public");
        const tenantContext = `tid ${tenantSchemaName(a)}`;
        expect(check("behavior", url, a, b, { CONCURRENCY: String(concurrency) })).toEqual({
          failedOfConcurrent: [],
          noop: [a, a, a],
          throwing: [a, a, a],
          answered: ["cached", a],
          withTenant: [tenantContext, tenantContext, tenantContext, "1"],
          // Each statement runs with the client that made it, and never in `public`.
          crossClient: [b],
          mixedClients: [a, b],
          codes: [
            "missingTable P2010",
            "unique P2010",
            "model P2002",
            "timeout P2010",
            "array P2010",
            "callback P2010",
          ],
          errorsThatDiffer: [],
          afterFailures: [a],
          sessions: ["0", "true"],
          atomic: [],
        });
        const log = await admin.query(`SELECT id FROM "${tenantSchemaName(a)}".orders_log`);
        expect(log.rows).toEqual([{ id: "trigger" }]);
        expect((await admin.query("SELECT id FROM public.orders_log")).rows).toEqual([]);
      } finally {
        await admin.query("DROP FUNCTION public.log_order() CASCADE");
        for (const schema of ["public", ...schemaSlugs.map(tenantSchemaName)]) {
          await admin.query(`DROP TABLE "${schema}".orders_log`);
        }
      }
    }

    /** Checks the transactions that Prisma ends on a server, and the rows that they left. */
    async function expectNoCommitOfAFailedTransaction(server: string, direct: boolean): Promise<void> {
      const [a, b] = schemaSlugs;
      const orders = `"${tenantSchemaName(a)}".orders`;
      await admin.query(`TRUNCATE ${orders}`);
      const rounds = [0, 1, 2, 3];
      expect(check("ended", loginUrl(server), a, b, { DIRECT: String(direct) })).toEqual({
        failed: rounds.flatMap(() => ["batch", "callback"]),
        stuck: [0],
        open: direct ? [10] : [],
      });
      const rows = await admin.query<{ id: string }>(`SELECT id FROM ${orders} ORDER BY id`);
      expect(rows.rows.map((r) => r.id)).toEqual(
        ["batch", "callback"].flatMap((form) => rounds.map((round) => `next-${form}${round}`)),
      );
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
      fs.writeFileSync(path.join(dir, "schema.prisma"), schemaFile(major));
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

    it.skipIf(!POOLER_URL || !driverAdapter)("runs raw SQL in the tenant schema through PgBouncer in transaction mode", async () => {
      // PgBouncer has one server connection for each login and database.
      await expectRawUseStaysWithTheTenant(POOLER_URL!, false);
    });

    it.runIf(driverAdapter)("keeps the limits, errors and extensions of a Prisma client", async () => {
      await expectUnchangedClientBehavior(BASE_URL, 40);
    }, 120_000);

    it.skipIf(!POOLER_URL || !driverAdapter)("keeps them through PgBouncer in transaction mode", async () => {
      // One server connection runs the statements in turn, so fewer of them wait.
      await expectUnchangedClientBehavior(POOLER_URL!, 8);
    }, 120_000);

    it.runIf(driverAdapter)("commits no work of a statement that reached the client time limit", async () => {
      const [a, b] = schemaSlugs;
      const orders = `"${tenantSchemaName(a)}".orders`;
      await admin.query(`TRUNCATE ${orders}`);
      expect(check("timeouts", tenantUrl, a, b)).toEqual({
        errors: ["Query read timeout", "Query read timeout"],
        stuck: ["0"],
      });
      const rows = await admin.query(`SELECT id FROM ${orders} ORDER BY id`);
      expect(rows.rows.map((r) => r.id)).toEqual(["late-next", "slow-next"]);
    });

    it.runIf(driverAdapter)("commits no write of a $transaction that Prisma rolls back", async () => {
      await expectNoCommitOfAFailedTransaction(BASE_URL, true);
    }, 120_000);

    it.skipIf(!POOLER_URL || !driverAdapter)("commits none of those writes through PgBouncer", async () => {
      await expectNoCommitOfAFailedTransaction(POOLER_URL!, false);
    }, 120_000);

    it.runIf(driverAdapter)("keeps the writes of other callers when a transaction reaches its time limit", async () => {
      const [a, b] = schemaSlugs;
      for (const slug of schemaSlugs) await admin.query(`TRUNCATE "${tenantSchemaName(slug)}".orders`);
      const seen = check("late-ends", tenantUrl, a, b) as unknown as {
        written: string[];
        wrongSchema: number;
        expired: number;
      };
      const stored = new Set<string>();
      for (const slug of schemaSlugs) {
        const r = await admin.query<{ id: string }>(`SELECT id FROM "${tenantSchemaName(slug)}".orders`);
        for (const row of r.rows) stored.add(row.id);
      }
      expect(seen.expired).toBeGreaterThan(0);
      expect(seen.written.length).toBeGreaterThan(0);
      expect(seen.written.filter((id) => !stored.has(id))).toEqual([]);
      expect(seen.wrongSchema).toBe(0);
      expect((await admin.query("SELECT id FROM public.orders")).rows).toEqual([{ id: "public-seed" }]);
    }, 60_000);

    it.runIf(driverAdapter)("keeps its server connection when a transaction ends in a normal way", async () => {
      const [a, b] = schemaSlugs;
      const table = `"${tenantSchemaName(a)}".dedup`;
      await admin.query(`CREATE TABLE ${table} (v int UNIQUE DEFERRABLE INITIALLY DEFERRED)`);
      await admin.query(`GRANT SELECT, INSERT ON ${table} TO "${tenantRole}"`);
      try {
        expect(check("normal-ends", tenantUrl, a, b)).toEqual({
          failures: ["abort", "failedCommit", "timeLimit"],
          connections: 1,
          stuck: 0,
        });
        expect((await admin.query(`SELECT v FROM ${table}`)).rows).toEqual([]);
      } finally {
        await admin.query(`DROP TABLE ${table}`);
      }
    }, 60_000);

    it.runIf(driverAdapter)("uses the extensions and functions of `public` with extraSearchPath", async () => {
      const [a, b] = schemaSlugs;
      const schema = `"${tenantSchemaName(a)}"`;
      const existing = await admin.query("SELECT 1 FROM pg_extension WHERE extname = 'citext'");
      await admin.query("CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public");
      try {
        await admin.query(`CREATE TABLE ${schema}.tags (name public.citext PRIMARY KEY)`);
        await admin.query(`INSERT INTO ${schema}.tags VALUES ('MixedCase')`);
        await admin.query("CREATE TABLE public.app_settings (value text)");
        await admin.query("INSERT INTO public.app_settings VALUES ('on')");
        await admin.query(`CREATE FUNCTION public.read_setting() RETURNS text LANGUAGE plpgsql AS
          $$ BEGIN RETURN (SELECT value FROM app_settings); END $$`);
        await admin.query(`GRANT SELECT ON ${schema}.tags, public.app_settings TO "${tenantRole}"`);
        await admin.query(`TRUNCATE ${schema}.orders`);
        await admin.query(`INSERT INTO ${schema}.orders VALUES ('seed', $1)`, [a]);

        // Without the option, the path holds the tenant schema only.
        expect(check("extensions", tenantUrl, a, b)).toEqual({ tags: [], setting: "no such table", orders: [a] });
        expect(check("extensions", tenantUrl, a, b, { EXTRA: "true" })).toEqual({
          tags: ["MixedCase"],
          setting: "on",
          orders: [a],
        });
      } finally {
        await admin.query("DROP FUNCTION IF EXISTS public.read_setting()");
        await admin.query("DROP TABLE IF EXISTS public.app_settings");
        await admin.query(`DROP TABLE IF EXISTS ${schema}.tags`);
        if (existing.rows.length === 0) await admin.query("DROP EXTENSION citext");
      }
    });

    it.runIf(driverAdapter)("runs a driver adapter that has #private members", () => {
      const [a, b] = schemaSlugs;
      expect(check("private", tenantUrl, a, b)).toEqual({ schema: [tenantSchemaName(a)], open: ["0"] });
    });

    it.runIf(driverAdapter)("keeps the process when the server ends a connection", () => {
      const [a, b] = schemaSlugs;
      expect(check("lost", tenantUrl, a, b)).toEqual({ schema: [tenantSchemaName(a)], someFailed: ["true"] });
    });

    it.runIf(major >= 7)("refuses the datasource URL form with an error that names the driverAdapter option", async () => {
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
