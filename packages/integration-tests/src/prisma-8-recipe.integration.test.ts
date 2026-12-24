import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ROLE_PREFIX, dropTestRole, urlFor } from "./helpers/role-model.js";

/**
 * Runs the Prisma 8 recipe of the Prisma guide against real PostgreSQL.
 *
 * The guide is the only source of the code: the test installs the packages that
 * the install block names, writes each code block to the file that its title
 * names, and runs `prisma contract emit` and the type check. It installs in a
 * temporary project, so it needs network access to the npm registry. The
 * workspace and its lockfile do not change.
 */

const GUIDE = fileURLToPath(
  new URL("../../../website/src/content/docs/guides/prisma-rls.mdx", import.meta.url),
);
const PREFIX = ROLE_PREFIX.replace(/[^a-z0-9_]/g, "");
const DATABASE = `${PREFIX}prisma8`;
const APP_ROLE = `${PREFIX}prisma8_app`;
const TENANT_A = "0a0a0a0a-0000-4000-8000-00000000000a";
const TENANT_B = "0b0b0b0b-0000-4000-8000-00000000000b";
const FILES = [
  "prisma.config.ts",
  "tsconfig.json",
  "src/prisma/contract.prisma",
  "src/prisma/db.ts",
  "src/tenant.ts",
  "src/main.ts",
];

/** Return the section `## Prisma 8` of the guide. */
function recipe(): string {
  const section = /^## Prisma 8\n[\s\S]*?(?=^## )/m.exec(fs.readFileSync(GUIDE, "utf8"));
  if (!section) throw new Error("The guide has no section ## Prisma 8");
  return section[0];
}

/** Return the code block of the recipe that has the title `title`. */
function block(title: string): string {
  const found = new RegExp(`^( *)\`\`\`\\w+ title="${title}"\\n([\\s\\S]*?)^ *\`\`\`$`, "m").exec(recipe());
  if (!found) throw new Error(`The recipe has no code block ${title}`);
  return found[2].replaceAll(new RegExp(`^${found[1]}`, "gm"), "");
}

/** Return `text` with `from` replaced. It fails when the guide no longer has `from`. */
function replaced(text: string, from: string | RegExp, to: string): string {
  if (text.search(from) < 0) throw new Error(`The recipe no longer contains ${from}`);
  return text.replaceAll(from, to);
}

/** The application code that drives the two files of the guide. */
const CHECK = `
import { all } from "@prisma/orm-postgres/orm-client";
import { db } from "./prisma/db.ts";
import { withTenant } from "./tenant.ts";

const [A, B] = process.argv.slice(2);
const outcome = async (work) => {
  try {
    return await work();
  } catch (err) {
    return err.sqlState ?? err.message;
  }
};
const order = (tx, tenantId, product) => tx.orm.public.Order.create({ tenantId, product });
const settings = () => db.raw.sql\`SELECT pg_backend_pid() AS pid,
    current_setting('app.current_tenant_id', true) AS tenant FROM pg_sleep(0.05)\`
  .returnsRow({ pid: "pg/int4@1", tenant: { codecId: "pg/text@1", nullable: true } })
  .build();
/** The tenant setting of the pooled connections, read without a transaction. */
const connections = async () =>
  (await Promise.all(Array.from({ length: 6 }, () => db.query(settings())))).map(([row]) => row);

const seen = {};
const a = await withTenant(A, (tx) => order(tx, A, "a-order"));
const b = await withTenant(B, (tx) => order(tx, B, "b-order"));
await withTenant(B, (tx) => tx.orm.public.OrderLine.create({ tenantId: B, orderId: b.id, sku: "b-line" }));

await withTenant(A, async (tx) => {
  seen.read = (await tx.orm.public.Order.all()).map((o) => o.product);
  seen.readById = await tx.orm.public.Order.where({ id: b.id }).first();
  seen.readLines = await tx.orm.public.OrderLine.all();
  seen.readRaw = (await tx.query(tx.raw.sql\`SELECT product FROM orders\`
    .returnsRow({ product: "pg/text@1" }).build())).map((row) => row.product);
  seen.update = await tx.orm.public.Order.where({ id: b.id }).updateFirst({ product: "taken" });
  seen.updateAll = await tx.orm.public.Order.where(all()).updateAndCount({ product: "a-changed" });
  seen.delete = await tx.orm.public.Order.where({ id: b.id }).deleteFirst();
  seen.deleteLines = await tx.orm.public.OrderLine.where(all()).deleteAndCount();
  seen.deleteRaw = (await tx.execute(tx.raw.sql\`DELETE FROM order_lines\`.affectedCount().build())).affectedRows;
});
// Each of these fails, and a failure ends its transaction.
seen.create = await outcome(() => withTenant(A, (tx) => order(tx, B, "forged")));
seen.upsert = await outcome(() => withTenant(A, (tx) => tx.orm.public.Order.upsert({
  create: { id: b.id, tenantId: A, product: "taken" },
  update: { product: "taken" },
  conflictOn: ["id"],
})));
seen.line = await outcome(() => withTenant(A, (tx) =>
  tx.orm.public.OrderLine.create({ tenantId: A, orderId: b.id, sku: "on-b" })));

seen.afterCommit = await connections();
seen.rollback = await outcome(() => withTenant(A, async (tx) => {
  await order(tx, A, "rolled-back");
  throw new Error("abort");
}));
seen.afterRollback = await connections();
seen.statementError = await outcome(() => withTenant(A, (tx) => order(tx, B, "forged")));
seen.afterError = await connections();

seen.outerRead = await db.orm.public.Order.all();
seen.outerCreate = await outcome(() => db.orm.public.Order.create({ tenantId: A, product: "outer" }));

seen.parallel = await Promise.all(Array.from({ length: 40 }, (_, i) => {
  const tenant = i % 2 ? B : A;
  return withTenant(tenant, async (tx) => {
    const [{ pid }] = await tx.query(settings());
    const rows = await tx.orm.public.Order.all();
    return { tenant, pid, owners: [...new Set(rows.map((o) => o.tenantId))] };
  });
}));

await db.close();
console.log("SEEN " + JSON.stringify(seen));
`;

/** An invalid ID against a port where no server listens. A query would fail to connect. */
const INVALID = `
import { db } from "./prisma/db.ts";
import { withTenant } from "./tenant.ts";

let called = false;
const messages = [];
for (const id of ["", "not-a-uuid", "0a0a0a0a-0000-4000-8000-00000000000a' OR true --"]) {
  try {
    await withTenant(id, async () => { called = true; });
    messages.push("no error");
  } catch (err) {
    messages.push(err.message);
  }
}
await db.close();
console.log("SEEN " + JSON.stringify({ called, messages }));
`;

let dir: string;
let admin: pg.Client;
let appUrl: string;

function run(cmd: string, args: string[], databaseUrl = appUrl): string {
  const res = spawnSync(cmd, args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: databaseUrl, DO_NOT_TRACK: "1" },
  });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status})\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

// Node before 22.18 needs the flag to run TypeScript. A later Node accepts it.
const node = (file: string, args: string[] = [], databaseUrl?: string): string =>
  run(process.execPath, ["--experimental-strip-types", file, ...args], databaseUrl);

function result<T>(out: string): T {
  const line = out.split("\n").find((l) => l.startsWith("SEEN "));
  if (!line) throw new Error(`no result from the check:\n${out}`);
  return JSON.parse(line.slice(5)) as T;
}

interface Seen {
  [key: string]: unknown;
  parallel: { tenant: string; pid: number; owners: string[] }[];
}

async function inDatabase<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: urlFor({ database: DATABASE }) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function dropFixtures(): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}"`);
  await dropTestRole(admin, APP_ROLE);
}

describe("the Prisma 8 recipe of the Prisma guide", () => {
  let mainOutput: string;
  let seen: Seen;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: urlFor({}) });
    await admin.connect();
    await dropFixtures();
    await admin.query(`CREATE DATABASE "${DATABASE}"`);
    await inDatabase((client) => client.query(replaced(block("schema.sql"), /\bapp_user\b/g, `"${APP_ROLE}"`)));

    const url = new URL(urlFor({ user: APP_ROLE, password: "app_user_pw", database: DATABASE }));
    appUrl = url.toString();

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-prisma-8-"));
    fs.mkdirSync(path.join(dir, "src/prisma"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), '{ "private": true, "type": "module" }\n');
    for (const line of block("Install").trim().split("\n")) {
      const [command, ...args] = line.split(" ");
      expect([command, args[0]]).toEqual(["npm", "install"]);
      run(command, [...args, "--no-audit", "--no-fund", "--ignore-scripts"]);
    }
    for (const file of FILES) {
      // Two connections make the parallel requests share and reuse them.
      const text = file === "src/prisma/db.ts" ? replaced(block(file), "max: 10", "max: 2") : block(file);
      fs.writeFileSync(path.join(dir, file), text);
    }
    run("npx", ["prisma", "contract", "emit"]);
    run("npx", ["tsc", "--noEmit"]);

    mainOutput = node("src/main.ts", [TENANT_A]);
    await inDatabase((client) => client.query("TRUNCATE orders, order_lines"));

    fs.writeFileSync(path.join(dir, "src/check.ts"), CHECK);
    fs.writeFileSync(path.join(dir, "src/invalid.ts"), INVALID);
    seen = result<Seen>(node("src/check.ts", [TENANT_A, TENANT_B]));
  }, 300_000);

  afterAll(async () => {
    await dropFixtures();
    await admin?.end();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("installs an exact version of each Prisma 8 package", () => {
    const names = block("Install").match(/(?<= )(@prisma\/\S+|prisma@\S+)/g) ?? [];
    expect(names.length).toBeGreaterThan(1);
    for (const name of names) expect(name).toMatch(/@8\.\d+\.\d+$/);
  });

  it("runs the example program of the recipe", () => {
    expect(mainOutput).toContain("Widget");
    expect(mainOutput).toContain("W-1");
  });

  it("does not let tenant A read a row of tenant B", () => {
    expect(seen.read).toEqual(["a-order"]);
    expect(seen.readRaw).toEqual(["a-order"]);
    expect(seen.readById).toBeNull();
    expect(seen.readLines).toEqual([]);
  });

  it("does not let tenant A create, update, upsert or delete a row of tenant B", async () => {
    expect(seen.create).toBe("42501");
    expect(seen.update).toBeNull();
    expect(seen.updateAll).toBe(1);
    expect(seen.upsert).toBe("42501");
    expect(seen.line).toBe("23503");
    expect(seen.delete).toBeNull();
    expect(seen.deleteLines).toBe(0);
    expect(seen.deleteRaw).toBe(0);
    await inDatabase(async (client) => {
      const orders = await client.query("SELECT product FROM orders WHERE tenant_id = $1", [TENANT_B]);
      expect(orders.rows).toEqual([{ product: "b-order" }]);
      const lines = await client.query("SELECT tenant_id, sku FROM order_lines");
      expect(lines.rows).toEqual([{ tenant_id: TENANT_B, sku: "b-line" }]);
    });
  });

  it("leaves no tenant on a connection after a commit, a rollback or a failed statement", () => {
    expect(seen.rollback).toBe("abort");
    expect(seen.statementError).toBe("42501");
    for (const key of ["afterCommit", "afterRollback", "afterError"]) {
      const rows = seen[key] as { pid: number; tenant: string | null }[];
      expect(new Set(rows.map((r) => r.pid)).size).toBe(2);
      expect(rows.map((r) => r.tenant || null)).toEqual(Array(6).fill(null));
    }
  });

  it("returns no row and accepts no row without a tenant", () => {
    expect(seen.outerRead).toEqual([]);
    expect(seen.outerCreate).toBe("42501");
  });

  it("does not mix the parallel requests of two tenants on a pool of two connections", () => {
    for (const request of seen.parallel) expect(request.owners).toEqual([request.tenant]);
    const pids = new Set(seen.parallel.map((r) => r.pid));
    expect(pids.size).toBe(2);
    for (const pid of pids) {
      const tenants = new Set(seen.parallel.filter((r) => r.pid === pid).map((r) => r.tenant));
      expect(tenants.size).toBe(2);
    }
  });

  it("refuses an invalid tenant ID before a query", () => {
    const closed = appUrl.replace(/@[^/]+\//, "@127.0.0.1:1/");
    expect(result(node("src/invalid.ts", [], closed))).toEqual({
      called: false,
      messages: Array(3).fill("The tenant ID is not a UUID."),
    });
  });
});
