import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, migrateAllSchemas } from "@stratum-hq/lib";
import { publishedCli1x, publishedLib1x } from "./helpers/published-1x.js";
import { readSchema } from "./helpers/schema-catalog.js";
import { BASE_URL, ROLE_PREFIX, controlRoleName, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * The preconditions of the 2.0 migration, on databases that the published 1.11
 * library migrated. Each refusal is compared with `stratum doctor --target 2.0`
 * of the published 0.12 CLI, and the printed actions run with that CLI.
 */

const PRELOAD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers/node-version.cjs");

const ADMIN = `${ROLE_PREFIX}pre_admin`;
const APP = `${ROLE_PREFIX}pre_app`;
const OTHER = `${ROLE_PREFIX}pre_other`;
/** A control role that no test database has before a printed command creates it. */
const NEW_CONTROL = `${ROLE_PREFIX}pre_new_control`;
/** A login whose name `db roles` does not accept. */
const ODD_LOGIN = `${ROLE_PREFIX}Ad-M2`;
const ROLES = [APP, ADMIN, OTHER, ODD_LOGIN, NEW_CONTROL, `${NEW_CONTROL}_a`, `${NEW_CONTROL}_b`];
const PASSWORD = "pre_pw";

const login = (database: string, user: string) => urlFor({ database, user, password: PASSWORD });
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

let base: pg.Client;
let control: string;
let lib1x: Awaited<ReturnType<typeof publishedLib1x>>;
let cli1x: string;
const databases: string[] = [];
let copies = 0;

async function createDatabase(suffix: string, template?: string, owner = ADMIN): Promise<string> {
  const database = scratchDatabase(`pre_${suffix}`);
  await base.query(`DROP DATABASE IF EXISTS ${q(database)} WITH (FORCE)`);
  const sql = `CREATE DATABASE ${q(database)} OWNER ${q(owner)}` + (template ? ` TEMPLATE ${q(template)}` : "");
  // pool.end() and a stopped CLI return before the server ends their sessions.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await base.query(sql);
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== "55006" || attempt === 50) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  databases.push(database);
  return database;
}

async function withPool<T>(connectionString: string, fn: (pool: pg.Pool) => Promise<T>, options?: string): Promise<T> {
  const pool = new pg.Pool({ connectionString, max: 3, options });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

/** Run statements as a superuser. */
const sql = (database: string, text: string) => withPool(urlFor({ database }), (pool) => pool.query(text));

const migrate20As = (database: string, user: string, controlRole?: string) =>
  withPool(login(database, user), (pool) => migrate({ pool, controlRole }));

const migrate20 = (database: string, controlRole?: string) => migrate20As(database, ADMIN, controlRole);

/** The schema and the rows of each table of a database. */
async function snapshot(database: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: urlFor({ database }) });
  await client.connect();
  try {
    const { rows: tables } = await client.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname <> 'information_schema' ORDER BY 1`,
    );
    const lines = await readSchema(client);
    for (const { name } of tables) {
      const { rows } = await client.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`);
      lines.push(...rows.map((r) => `${name} ${r.row}`));
    }
    return lines;
  } finally {
    await client.end();
  }
}

/** Run `refused`, expect that the database does not change, and return the message of the error. */
async function refusal(database: string, refused: () => Promise<unknown> = () => migrate20(database)): Promise<string> {
  const before = await snapshot(database);
  const error = await refused().then(
    () => undefined,
    (err: Error) => err,
  );
  expect(await snapshot(database)).toEqual(before);
  expect(error?.message).toMatch(/^\[stratum\] The 2\.0 migration changed nothing: /);
  return error!.message;
}

/** The names of the failed preconditions in a message that lists them. */
const listed = (message: string): string[] => [...new Set([...message.matchAll(/^- ([^:]+):/gm)].map((m) => m[1]))];

function cli(args: string[], env: Record<string, string>): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, ["--require", PRELOAD, cli1x, ...args], {
    encoding: "utf8",
    cwd: os.tmpdir(),
    env: { ...process.env, NO_COLOR: "1", DATABASE_URL: "", DATABASE_ADMIN_URL: "", ...env },
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

/** Run the published 1.11 doctor, and return its exit code and the checks that fail. */
function doctor(database: string): { code: number | null; failed: string[]; out: string } {
  const { code, out } = cli(
    ["doctor", "--target", "2.0", "--database-url", login(database, APP), "--admin-database-url", login(database, ADMIN)],
    { STRATUM_API_KEY_HMAC_SECRET: "0".repeat(64) },
  );
  const readiness = out.slice(out.indexOf("Readiness for 2.0"));
  return { code, out, failed: [...readiness.matchAll(/^ {2}✗ (.+?)(?: {2,}|$)/gm)].map((m) => m[1]) };
}

/**
 * Run each command and statement that a message prints, in the printed order:
 * the CLI commands with the published CLI, the SQL as a superuser. `manual`
 * gives the SQL for an item that names an object and prints no statement.
 */
async function doPrinted(
  database: string,
  message: string,
  { admin = ADMIN, manual = {} as Record<string, string> } = {},
): Promise<number> {
  let done = 0;
  for (const line of message.split("\n")) {
    const object = manual[line.trim()];
    if (object) {
      await sql(database, object);
      done += 1;
    }
    const command = /^ {4}npx @stratum-hq\/cli@0\.12 (.*)$/.exec(line);
    const statement = /(?:^ {4}|run as a superuser: )((?:GRANT|ALTER|DROP|SELECT|UPDATE) .*;)$/.exec(line);
    if (command) {
      const args = command[1].split(" ");
      const env: Record<string, string> =
        args[1] === "lock" ? { DATABASE_ADMIN_URL: login(database, admin) } : { DATABASE_URL: urlFor({ database }) };
      const run = cli(args, env);
      expect(run.code, `${line}\n${run.out}`).toBe(0);
    }
    if (statement) await sql(database, statement[1]);
    if (command || statement) done += 1;
  }
  return done;
}

/** A database that the published 1.11 library migrated on the admin login, with no `db` command. */
async function migrated1x(suffix: string): Promise<string> {
  const database = await createDatabase(suffix);
  await sql(database, `CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"`);
  await withPool(login(database, ADMIN), (pool) => lib1x.migrate({ pool, controlRole: control, applyControlRole: true }));
  return database;
}

/** Turn the legacy switch of each schema off, as `db lock` does. */
const lock = (database: string, ...schemas: string[]) =>
  sql(database, schemas.map((s) => `UPDATE ${q(s)}.stratum_security SET legacy_guc_bypass = false`).join(";"));

/** A database that is ready for 2.0, and copies of it. */
let ready: string;
const copy = () => createDatabase(`copy${(copies += 1)}`, ready);

beforeAll(async () => {
  lib1x = await publishedLib1x();
  cli1x = await publishedCli1x();
  base = new pg.Client({ connectionString: BASE_URL });
  await base.connect();
  control = await controlRoleName(base);
  for (const role of ROLES) await dropTestRole(base, role);
  for (const role of [APP, ADMIN, OTHER, ODD_LOGIN]) {
    await base.query(`CREATE ROLE ${q(role)} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  await base.query(`DO $$ BEGIN CREATE ROLE ${q(control)} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await base.query(`GRANT ${q(control)} TO ${q(ADMIN)} WITH INHERIT TRUE, SET TRUE`);
  ready = await migrated1x("ready");
  const roles = cli(
    ["db", "roles", "--apply", "--control-role", control, "--admin-role", ADMIN, "--app-role", APP],
    { DATABASE_URL: urlFor({ database: ready }) },
  );
  expect(roles.code, roles.out).toBe(0);
  await lock(ready, "public");
  await sql(ready, `INSERT INTO tenants (name, slug, ancestry_path) VALUES ('Acme', 'acme', '/')`);
}, 600_000);

afterAll(async () => {
  // Not WITH (FORCE): a terminated session is an uncaught error in the test process.
  for (const database of databases) await base.query(`DROP DATABASE IF EXISTS ${q(database)}`);
  for (const role of ROLES) await dropTestRole(base, role);
  await base.end();
}, 120_000);

describe("a database that is ready", () => {
  it("passes the 1.11 doctor and migrates", async () => {
    const database = await copy();
    expect(doctor(database)).toMatchObject({ code: 0, failed: [] });
    await migrate20(database);
  });

  it("migrates with the old name 002_sort_order.sql, which the 1.11 doctor accepts", async () => {
    const database = await copy();
    await sql(database, "INSERT INTO _migrations (name) VALUES ('002_sort_order.sql')");
    expect(doctor(database)).toMatchObject({ code: 0, failed: [] });
    await migrate20(database);
  });

  it("migrates with the objects and the names of an application", async () => {
    const database = await copy();
    await sql(
      database,
      `CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm SCHEMA extensions;
       CREATE SCHEMA shop;
       CREATE TABLE shop.tenants (id int, name text);
       CREATE TABLE shop.config_entries (id int); CREATE TABLE shop.permission_policies (id int);
       CREATE TABLE public.orders (id int PRIMARY KEY, tenant_id uuid REFERENCES public.tenants (id), note text);
       CREATE INDEX orders_note ON public.orders USING gin (note extensions.gin_trgm_ops);
       ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
       CREATE POLICY orders_tenant ON public.orders
         USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
       CREATE VIEW public.tenant_names AS SELECT id, name, ancestry_path FROM public.tenants;
       CREATE VIEW public.order_owners AS SELECT o.id, t.name FROM public.orders o JOIN public.tenants t ON t.id = o.tenant_id;
       CREATE FUNCTION shop.order_count() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM public.orders';
       CREATE TABLE backup_tenants AS TABLE public.tenants;
       CREATE POLICY app_extra ON public.config_entries FOR SELECT USING (false);
       ALTER DEFAULT PRIVILEGES FOR ROLE ${q(ADMIN)} GRANT SELECT ON TABLES TO ${q(APP)};
       INSERT INTO _migrations (name) VALUES ('100_app_users.sql'), ('20240101_init.sql'), ('2024_orders.sql'), ('add-users')`,
    );
    const run = doctor(database);
    expect(run.failed).toEqual([]);
    await migrate20(database);
  });
});

/** A change to a ready database, the check of the 1.11 doctor that fails, and text of the refusal. */
interface Case {
  name: string;
  change: () => string;
  /** The label of the doctor check. */
  doctor: string;
  /** The precondition in the list, or undefined for a refusal that stops alone. */
  check?: string;
  text: () => (string | RegExp)[];
  restore?: () => Promise<unknown>;
}

const CASES: Case[] = [
  {
    name: "a missing 1.x migration",
    change: () => "DELETE FROM _migrations WHERE name = '033_api_keys_tenant_index.sql'",
    doctor: "Migrations",
    text: () => ["033_api_keys_tenant_index.sql", "last 1.11 release"],
  },
  {
    name: "a migration that 2.0 does not know",
    change: () => "INSERT INTO _migrations (name) VALUES ('036_from_the_future.sql')",
    doctor: "Migrations",
    text: () => ["036_from_the_future.sql", "Use a newer 2.x release"],
  },
  {
    name: "a lost Stratum table",
    change: () => "ALTER TABLE usage_events RENAME TO lost",
    doctor: "Migrations",
    text: () => ["table usage_events", "restore each one from a backup"],
  },
  {
    name: "a login that is not a member of the control role",
    change: () => `REVOKE ${q(control)} FROM ${q(ADMIN)}`,
    doctor: "Admin login",
    text: () => [`GRANT ${q(control)} TO ${q(ADMIN)} WITH INHERIT TRUE, SET TRUE;`],
    restore: () => base.query(`GRANT ${q(control)} TO ${q(ADMIN)} WITH INHERIT TRUE, SET TRUE`),
  },
  {
    name: "a table and a function with another owner",
    change: () => "ALTER TABLE webhooks OWNER TO CURRENT_USER; ALTER FUNCTION maintain_ancestry_ltree() OWNER TO CURRENT_USER",
    doctor: "Owner",
    check: "Owner",
    text: () => [`ALTER TABLE public.webhooks OWNER TO ${ADMIN};`, `ALTER FUNCTION public.maintain_ancestry_ltree() OWNER TO ${ADMIN};`],
  },
  {
    name: "a policy of the control role that is missing",
    change: () => "DROP POLICY stratum_control_plane ON tenants",
    doctor: "Control role",
    check: "Control role",
    text: () => ["differs: tenants", /npx @stratum-hq\/cli@0\.12 db roles --apply --schema public --control-role \S+ --admin-role/],
  },
  {
    name: "a policy of the control role for another role",
    change: () => `ALTER POLICY stratum_control_plane ON usage_events TO ${q(OTHER)}`,
    doctor: "Control role",
    check: "Control role",
    text: () => ["DROP POLICY stratum_control_plane ON public.usage_events;", "differs: usage_events"],
  },
  {
    name: "a control role that can log in",
    change: () => `ALTER ROLE ${q(control)} LOGIN`,
    doctor: "Control role",
    check: "Control role",
    text: () => [`ALTER ROLE ${control} NOLOGIN NOSUPERUSER NOBYPASSRLS;`],
    restore: () => base.query(`ALTER ROLE ${q(control)} NOLOGIN`),
  },
  {
    name: "an admin login without the TEMPORARY privilege",
    change: () => `DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, ${q(ADMIN)}', current_database()); END $$;
      ALTER TABLE tenants OWNER TO ${q(ADMIN)}`,
    doctor: "Control role",
    check: "Control role",
    text: () => [/GRANT TEMPORARY ON DATABASE \S+ TO "/],
  },
  {
    name: "a rule on a Stratum table",
    change: () => "CREATE RULE pre_rule AS ON INSERT TO regions DO ALSO NOTIFY pre",
    doctor: "Integrity",
    check: "Integrity",
    text: () => ["rule pre_rule on regions"],
  },
  {
    name: "the legacy switch on",
    change: () => "UPDATE stratum_security SET legacy_guc_bypass = true",
    doctor: "Legacy switch",
    check: "Legacy switch",
    text: () => ["npx @stratum-hq/cli@0.12 db lock --schema public"],
  },
  {
    name: "a view and an index of the application on ancestry_ltree",
    change: () => `CREATE VIEW public."Paths" AS SELECT ancestry_ltree FROM tenants;
      CREATE INDEX "Path Index" ON tenants (ancestry_ltree)`,
    doctor: "Path column",
    check: "Path column",
    text: () => ['view public."Paths"', 'index public."Path Index"'],
  },
  {
    name: "policies and functions of the application that use the legacy path",
    change: () => `CREATE SCHEMA "Ready App";
      CREATE TABLE "Ready App"."Order ""Lines""" (id int);
      CREATE POLICY "Ops can ""see""" ON "Ready App"."Order ""Lines""" USING (current_setting('app.bypass_rls', true) = 'on');
      CREATE FUNCTION "Ready App"."Is Ops"() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RETURN public.stratum_legacy_bypass(); END $$;
      CREATE FUNCTION public.ready_atomic() RETURNS text LANGUAGE sql BEGIN ATOMIC SELECT current_setting('app.bypass_rls', true); END;
      CREATE FUNCTION public.ready_config() RETURNS int LANGUAGE sql SET app.bypass_rls = 'on' AS 'SELECT 1';
      CREATE FUNCTION public.stratum_subtree_tenant_ids(int) RETURNS text LANGUAGE sql AS $$ SELECT current_setting('app.bypass_rls', true) $$;
      CREATE VIEW public.ready_view AS SELECT 1 AS one WHERE public.stratum_legacy_bypass()`,
    doctor: "Policies",
    check: "Policies",
    text: () => [
      'policy "Ops can ""see""" on "Ready App"."Order ""Lines"""',
      '"Ready App"."Is Ops"()',
      "ready_atomic()",
      "ready_config()",
      "stratum_subtree_tenant_ids(integer)",
      "view public.ready_view",
    ],
  },
];

describe("one failed precondition", () => {
  it.each(CASES)("$name: migrate() changes nothing, and the 1.11 doctor fails too", async (c) => {
    const database = await copy();
    try {
      await sql(database, c.change());
      expect(doctor(database).failed).toContain(c.doctor);
      const message = await refusal(database);
      expect(listed(message)).toEqual(c.check ? [c.check] : []);
      for (const text of c.text()) expect(message).toMatch(text);
      expect(message).toContain("https://docs.stratum-hq.org/guides/v2-migration/#pglite");
      expect(message).not.toContain(PASSWORD);
    } finally {
      await c.restore?.();
    }
  }, 120_000);

  it("lists every failed precondition in one error, with the integrity check first", async () => {
    const database = await copy();
    await sql(
      database,
      `DROP POLICY stratum_control_plane ON tenants;
       CREATE RULE pre_rule AS ON INSERT TO regions DO ALSO NOTIFY pre;
       UPDATE stratum_security SET legacy_guc_bypass = true`,
    );
    expect(listed(await refusal(database))).toEqual(["Integrity", "Control role", "Legacy switch"]);
  });

  it("refuses a switch that a changed policy hides from the login", async () => {
    const database = await copy();
    await sql(
      database,
      `UPDATE stratum_security SET legacy_guc_bypass = true;
       CREATE POLICY pre_hide ON stratum_security AS RESTRICTIVE USING (false)`,
    );
    expect(listed(await refusal(database))).toEqual(["Legacy switch"]);
  });
});

const RLS_TABLES = [
  "tenants", "config_entries", "permission_policies", "audit_logs", "webhook_events", "webhook_deliveries",
  "webhooks", "consent_records", "abac_policies", "api_keys", "tenant_domains", "roles", "principal_roles",
  "usage_events", "regions", "stratum_security",
];

describe("each change to the row-level security, the functions and the rights of 1.11", () => {
  const changes: ((table: string) => string)[] = [
    (t) => `ALTER POLICY stratum_control_plane ON ${t} USING (false)`,
    (t) => `ALTER POLICY stratum_control_plane ON ${t} WITH CHECK (false)`,
    (t) => `DROP POLICY stratum_control_plane ON ${t}`,
    (t) => `ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`,
    (t) => `ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`,
    (t) => `ALTER POLICY stratum_control_plane ON ${t} TO PUBLIC`,
    (t) => `DROP POLICY stratum_control_plane ON ${t};
      CREATE POLICY stratum_control_plane ON ${t} FOR SELECT TO ${q(control)} USING (true)`,
    (t) => `DROP POLICY stratum_control_plane ON ${t};
      CREATE POLICY stratum_control_plane ON ${t} AS RESTRICTIVE TO ${q(control)} USING (true) WITH CHECK (true)`,
    (t) => `REVOKE UPDATE ON ${t} FROM ${q(control)}`,
  ];

  it("is named for each table", async () => {
    const database = await copy();
    for (const change of changes) {
      await sql(database, RLS_TABLES.map(change).join(";"));
      const message = await refusal(database);
      for (const table of RLS_TABLES) expect(message, change(table)).toMatch(new RegExp(`\\b${table}\\b`));
      await sql(
        database,
        `${RLS_TABLES.map((table) => `DROP POLICY IF EXISTS stratum_control_plane ON ${table};`).join("")}
         GRANT UPDATE ON ${RLS_TABLES.join(", ")} TO ${q(control)};
         SELECT public.stratum_apply_control_role('${control}', 'public')`,
      );
    }
    await migrate20(database);
  }, 120_000);

  it("is named for each tenant policy and each function of the control role", async () => {
    const database = await copy();
    const functions = [
      "stratum_legacy_bypass",
      "stratum_subtree_tenant_ids",
      "refuse_tenant_parent_cycle",
      "refuse_tenant_tree_column_change",
    ];
    await sql(
      database,
      [
        "ALTER POLICY tenant_isolation ON config_entries USING (true)",
        "DROP POLICY tenant_isolation ON audit_logs",
        "DROP POLICY tenant_subtree_read ON roles",
        ...functions.map((f) => `ALTER FUNCTION ${f}() SET search_path = public`),
      ].join(";"),
    );
    const message = await refusal(database);
    expect(message).toContain("differs: audit_logs, config_entries, roles");
    for (const name of functions) expect(message).toContain(`function ${name} is not as`);
  });
});

describe("each lost or changed Stratum object", () => {
  it("is named for each table that is missing", async () => {
    const database = await copy();
    for (const table of RLS_TABLES.filter((t) => t !== "tenants")) {
      await sql(database, `ALTER TABLE ${table} RENAME TO pre_lost`);
      expect(await refusal(database), table).toContain(`table ${table}`);
      await sql(database, `ALTER TABLE pre_lost RENAME TO ${table}`);
    }
    await migrate20(database);
  }, 120_000);

  it.each(["update_updated_at_column", "maintain_ancestry_ltree", "propagate_ancestry_ltree", "stratum_apply_control_role"])(
    "is named when the function %s is missing",
    async (name) => {
      const database = await copy();
      const args = name === "stratum_apply_control_role" ? "text, text" : "";
      await sql(database, `ALTER FUNCTION ${name}(${args}) RENAME TO pre_lost`);
      expect(await refusal(database)).toContain(`function ${name}`);
    },
    60_000,
  );

  it.each([`OWNER TO ${q(ADMIN)}`, "IMMUTABLE"])("is named for a function of the control role: %s", async (change) => {
    const database = await copy();
    await sql(database, `ALTER FUNCTION stratum_subtree_tenant_ids() ${change}`);
    expect(await refusal(database)).toContain("function stratum_subtree_tenant_ids is not as");
  });
});

describe("the printed commands, run with the published CLI", () => {
  it("make a database without the control role ready", async () => {
    const database = await createDatabase("printed");
    await sql(database, `CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"`);
    // The admin login is not a superuser and does not ask for the control role, so 1.11 does not apply it.
    await withPool(login(database, ADMIN), (pool) => lib1x.migrate({ pool, controlRole: NEW_CONTROL }));

    const message = await refusal(database, () => migrate20(database, NEW_CONTROL));
    expect(listed(message)).toEqual(["Control role", "Legacy switch"]);
    expect(message).toContain(
      `npx @stratum-hq/cli@0.12 db roles --apply --schema public --control-role ${NEW_CONTROL} --admin-role ${ADMIN}`,
    );
    expect(await doPrinted(database, message)).toBe(2);
    await migrate20(database);
  }, 120_000);

  it("make a database with other owners and another login ready", async () => {
    const database = await copy();
    await sql(database, "ALTER TABLE webhooks OWNER TO CURRENT_USER");
    await base.query(`REVOKE ${q(control)} FROM ${q(ADMIN)}`);
    expect(await doPrinted(database, await refusal(database))).toBe(1);
    expect(await doPrinted(database, await refusal(database))).toBe(1);
    await migrate20(database);
  }, 120_000);

  it("are SQL statements for a schema with a name that the CLI refuses", async () => {
    const schema = 'Ready "Odd" schema';
    const searchPath = `-c search_path=${`${q(schema)},public`.replace(/[\\ ]/g, "\\$&")}`;
    const database = await createDatabase("odd");
    await sql(database, `CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"; CREATE SCHEMA ${q(schema)} AUTHORIZATION ${q(ADMIN)}`);
    const run = (fn: (pool: pg.Pool) => Promise<void>) => withPool(login(database, ADMIN), fn, searchPath);
    await run((pool) => lib1x.migrate({ pool, controlRole: control }));
    await sql(database, `DROP POLICY stratum_control_plane ON ${q(schema)}.tenants`);

    const message = await refusal(database, () => run((pool) => migrate({ pool })));
    expect(await doPrinted(database, message)).toBe(2);
    await run((pool) => migrate({ pool }));
  }, 120_000);
});

describe("a login that cannot read _migrations", () => {
  it("gets the statements of the 1.11 doctor that change the owner, after a superuser ran 1.11", async () => {
    const database = await createDatabase("superuser_owner");
    await sql(database, `CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"`);
    await withPool(urlFor({ database }), (pool) => lib1x.migrate({ pool, controlRole: control }));
    const roles = cli(["db", "roles", "--apply", "--control-role", control, "--admin-role", ADMIN, "--app-role", APP], {
      DATABASE_URL: urlFor({ database }),
    });
    expect(roles.code, roles.out).toBe(0);
    const locked = cli(["db", "lock"], { DATABASE_ADMIN_URL: login(database, ADMIN) });
    expect(locked.code, locked.out).toBe(0);

    const message = await refusal(database);

    expect(listed(message)).toEqual(["Owner"]);
    const statements = (text: string) => [...text.matchAll(/^ {4}(?:→ )?(ALTER .*;)$/gm)].map((m) => m[1]).sort();
    expect(statements(message)).toContain(`ALTER TABLE public._migrations OWNER TO ${ADMIN};`);
    expect(statements(message)).toEqual(statements(doctor(database).out));
    await doPrinted(database, message);
    await migrate20(database);
  }, 120_000);

  it("gets a refusal for a 2.0 schema, and a login that reads it needs no other right", async () => {
    const database = await copy();
    await migrate20(database);
    await sql(database, `GRANT USAGE ON SCHEMA public TO ${q(OTHER)}`);
    const asOther = () => migrate20As(database, OTHER);

    expect(await refusal(database, asOther)).toContain(`GRANT ${q(control)} TO ${q(OTHER)}`);

    await sql(database, `GRANT SELECT ON _migrations TO ${q(OTHER)}`);
    await asOther();

    await sql(database, "ALTER TABLE _migrations OWNER TO CURRENT_USER; REVOKE ALL ON _migrations FROM PUBLIC");
    await sql(database, `REVOKE ALL ON _migrations FROM ${q(ADMIN)}`);
    const message = await refusal(database);
    expect(message).toContain(`ALTER TABLE public._migrations OWNER TO ${ADMIN};`);
    await doPrinted(database, message);
    await migrate20(database);
  }, 120_000);
});

describe("several failed preconditions", () => {
  it("are listed in the order in which the printed actions work", async () => {
    const database = await copy();
    await sql(
      database,
      `DROP POLICY stratum_control_plane ON tenants;
       CREATE RULE pre_rule AS ON INSERT TO regions DO ALSO NOTIFY pre;
       UPDATE stratum_security SET legacy_guc_bypass = true;
       ALTER TABLE webhooks OWNER TO CURRENT_USER;
       CREATE VIEW public.pre_switch AS SELECT legacy_guc_bypass FROM stratum_security`,
    );

    const message = await refusal(database);

    expect(message).toContain("Do the actions in this order");
    expect(listed(message)).toEqual(["Integrity", "Owner", "Control role", "Legacy switch", "Dependent objects"]);
    await doPrinted(database, message, {
      manual: {
        "rule pre_rule on regions": "DROP RULE pre_rule ON regions",
        "view public.pre_switch": "DROP VIEW public.pre_switch",
      },
    });
    await migrate20(database);
  }, 120_000);

  it.each([
    ["a login that owns the objects", false],
    ["another owner of a table and a function", true],
  ])(
    "print the GRANT for a login name that `db roles` refuses: %s",
    async (_name, otherOwner) => {
      const database = await createDatabase(`odd_login_${otherOwner}`, undefined, ODD_LOGIN);
      const newControl = `${NEW_CONTROL}_${otherOwner ? "b" : "a"}`;
      await sql(database, `CREATE EXTENSION ltree; CREATE EXTENSION "uuid-ossp"`);
      await withPool(login(database, ODD_LOGIN), (pool) => lib1x.migrate({ pool, controlRole: newControl }));
      if (otherOwner) {
        await sql(database, "ALTER TABLE webhooks OWNER TO CURRENT_USER; ALTER FUNCTION update_updated_at_column() OWNER TO CURRENT_USER");
      }
      const run = () => migrate20As(database, ODD_LOGIN, newControl);

      const message = await refusal(database, run);

      expect(message).toContain(`GRANT "${newControl}" TO ${q(ODD_LOGIN)} WITH INHERIT TRUE, SET TRUE;`);
      expect(message).toContain("create a separate admin login first");
      expect(message).toContain("https://docs.stratum-hq.org/guides/hardening-roles/");
      await doPrinted(database, message, { admin: ODD_LOGIN });
      await run();
    },
    120_000,
  );
});

describe("an object of the application that depends on what the migration removes", () => {
  it.each([
    ["a view", "CREATE VIEW public.dep AS SELECT * FROM stratum_security", "view public.dep", "DROP VIEW public.dep"],
    [
      "a materialized view",
      "CREATE MATERIALIZED VIEW public.dep AS SELECT updated_at FROM stratum_security",
      "materialized view public.dep",
      "DROP MATERIALIZED VIEW public.dep",
    ],
    [
      "a foreign key",
      "CREATE TABLE public.dep (id boolean CONSTRAINT dep_fk REFERENCES stratum_security (id))",
      "constraint dep_fk on table public.dep",
      "DROP TABLE public.dep",
    ],
    [
      "an SQL function",
      "CREATE FUNCTION public.dep() RETURNS boolean LANGUAGE sql BEGIN ATOMIC SELECT legacy_guc_bypass FROM public.stratum_security; END",
      "function public.dep()",
      "DROP FUNCTION public.dep()",
    ],
    [
      "a policy on another table",
      `CREATE TABLE public.dep (id int); ALTER TABLE public.dep ENABLE ROW LEVEL SECURITY;
       CREATE POLICY dep_policy ON public.dep USING (EXISTS (SELECT 1 FROM public.stratum_security))`,
      "policy dep_policy on table public.dep",
      "DROP TABLE public.dep",
    ],
    [
      "a column of the row type",
      "CREATE TABLE public.dep (old public.stratum_security)",
      "column old of table public.dep",
      "DROP TABLE public.dep",
    ],
    [
      "a trigger that calls maintain_ancestry_ltree()",
      "CREATE TRIGGER dep_trigger BEFORE INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION maintain_ancestry_ltree()",
      "trigger dep_trigger on table public.tenants",
      "DROP TRIGGER dep_trigger ON tenants",
    ],
    [
      "a trigger that calls propagate_ancestry_ltree()",
      "CREATE TABLE public.dep (id int); CREATE TRIGGER dep_trigger AFTER UPDATE ON public.dep FOR EACH ROW EXECUTE FUNCTION public.propagate_ancestry_ltree()",
      "trigger dep_trigger on table public.dep",
      "DROP TABLE public.dep",
    ],
  ])("%s: is named, and the 1.11 doctor does not report it", async (_name, create, object, drop) => {
    const database = await copy();
    await sql(database, create);
    // The one difference from the 1.11 doctor (AC17): it has no check for these objects.
    expect(doctor(database).failed).toEqual([]);

    const message = await refusal(database);

    expect(listed(message)).toEqual(["Dependent objects"]);
    expect(message).toContain(`    ${object}`);
    await sql(database, drop);
    await migrate20(database);
  }, 60_000);
});

describe("other objects and states that need their own action", () => {
  it.each(["FUNCTION", "PROCEDURE"])(
    "names a %s with stratum_legacy_bypass() as a default, which the 1.11 doctor does not report",
    async (kind) => {
      const database = await copy();
      const body = kind === "FUNCTION" ? "RETURNS int LANGUAGE sql AS 'SELECT 1'" : "LANGUAGE sql AS 'SELECT 1'";
      await sql(database, `CREATE ${kind} public.dep(x boolean DEFAULT public.stratum_legacy_bypass()) ${body}`);
      // An accepted difference from the 1.11 doctor, as for the dependent objects.
      expect(doctor(database).failed).toEqual([]);

      const message = await refusal(database);

      expect(listed(message)).toEqual(["Policies"]);
      expect(message).toContain("    function public.dep(boolean)");
      await sql(database, `DROP ${kind} public.dep(boolean)`);
      await migrate20(database);
    },
    60_000,
  );

  it("names the dependents that PostgreSQL finds only when the migration drops", async () => {
    const database = await copy();
    await sql(
      database,
      `CREATE TABLE public.kid () INHERITS (tenants); ALTER TABLE public.kid OWNER TO ${q(ADMIN)};
       CREATE VIEW public.kid_paths AS SELECT ancestry_ltree FROM public.kid`,
    );
    let cause: unknown;

    const message = await refusal(database, () =>
      migrate20(database).catch((err: Error) => {
        cause = err.cause;
        throw err;
      }),
    );

    expect(message).toContain("objects outside Stratum depend on what 2.0 removes");
    expect(message).toContain("view public.kid_paths depends on");
    expect(cause).toMatchObject({ code: "2BP01" });
    await sql(database, "DROP VIEW public.kid_paths");
    await migrate20(database);
  }, 60_000);

  it("names a policy that hides the switch, with the statement that drops it", async () => {
    const database = await copy();
    await sql(
      database,
      `UPDATE stratum_security SET legacy_guc_bypass = true;
       CREATE POLICY "Hide ""it""" ON stratum_security AS RESTRICTIVE USING (false);
       CREATE RULE pre_rule AS ON INSERT TO regions DO ALSO NOTIFY pre`,
    );
    const manual = { "rule pre_rule on regions": "DROP RULE pre_rule ON regions" };

    const message = await refusal(database);

    expect(message).toContain(`DROP POLICY "Hide ""it""" ON public.stratum_security;`);
    expect(message.indexOf("DROP POLICY")).toBeLessThan(message.indexOf("pre_rule"));
    expect(message).toContain("run migrate() again");
    await doPrinted(database, message, { manual });
    const next = await refusal(database);
    expect(next).toContain("db lock --schema public");
    await doPrinted(database, next);
    await migrate20(database);
  }, 120_000);

  it("prints only the actions that work without the comparison of the policies", async () => {
    const database = await copy();
    await sql(
      database,
      `DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, ${q(ADMIN)}', current_database()); END $$;
       DROP POLICY stratum_control_plane ON tenants;
       UPDATE stratum_security SET legacy_guc_bypass = true;
       ALTER TABLE webhooks OWNER TO CURRENT_USER`,
    );

    const message = await refusal(database);

    expect(listed(message)).toEqual(["Control role", "Owner"]);
    expect(message).not.toContain("db lock");
    expect(message).not.toContain("db roles");
    expect(message).toContain("run migrate() again");
    await doPrinted(database, message);
    const next = await refusal(database);
    expect(listed(next)).toEqual(["Control role", "Legacy switch"]);
    await doPrinted(database, next);
    await migrate20(database);
  }, 120_000);
});

describe("tenant schemas that are still on 1.x", () => {
  const schemas = ["tenant_one", "tenant_two", "tenant_three", "tenant_four"];

  it("do not count as foreign objects, and a failed schema fails alone", async () => {
    const database = await copy();
    await withPool(login(database, ADMIN), async (pool) => {
      for (const schema of schemas) {
        await pool.query(
          `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy) VALUES ($1, $1, '/', 'SCHEMA_PER_TENANT')`,
          [schema.replace("tenant_", "")],
        );
      }
    });
    await sql(database, `DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO ${q(ADMIN)}', current_database()); END $$`);
    await withPool(login(database, ADMIN), async (pool) => {
      for (const schema of schemas) await pool.query(`CREATE SCHEMA ${schema}`);
      expect((await lib1x.migrateAllSchemas({ pool })).failed).toEqual([]);
    });
    await lock(database, ...schemas.slice(1));
    expect(doctor(database).failed).toEqual(["Legacy switch"]);

    // The Stratum objects of the 1.x tenant schemas use the legacy path.
    await migrate20(database);
    const result = await withPool(login(database, ADMIN), (pool) => migrateAllSchemas({ pool }));

    expect(result.succeeded.sort()).toEqual(schemas.slice(1).sort());
    expect(result.failed.map((f) => f.schema)).toEqual(["tenant_one"]);
    expect(result.failed[0].error.message).toContain("db lock --schema tenant_one");
    await lock(database, "tenant_one");
    const again = await withPool(login(database, ADMIN), (pool) => migrateAllSchemas({ pool }));
    expect(again.failed).toEqual([]);
  }, 120_000);
});
