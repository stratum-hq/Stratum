import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { STRATUM_RLS_TABLES, STRATUM_TABLES, migrate, migrateAllSchemas, stratumSchemas } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, controlRoleName, scratchDatabase, urlFor } from "./helpers/role-model.js";
import { STARTING_POINTS, restoreStoredDatabase } from "./helpers/upgrade-fixtures.js";

/**
 * A table of changes to a correct database, each with the readiness check
 * that must fail. The first part calls the checks in this process, because
 * one start of the CLI for each Stratum table takes too long. The second part
 * runs the CLI, does each printed action in the printed order, and expects
 * exit code 0.
 *
 * Each round makes one change to each Stratum table, a different one for each
 * table, and the check must name every table. After one round for each change,
 * every table had every change.
 *
 * STRATUM_IT_BASE_CLI has the same meaning as in the other readiness test.
 */

interface ReadinessResult {
  status: "pass" | "fail";
  label: string;
  summary: string;
  details?: string[];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../../cli/dist/index.js");
const BASE_CLI = process.env.STRATUM_IT_BASE_CLI;
const PRELOAD = path.resolve(__dirname, "helpers/node-version.cjs");
const { readinessChecks } = createRequire(import.meta.url)("../../cli/dist/commands/readiness.js") as {
  readinessChecks: (o: { pool: pg.Pool; adminPool?: pg.Pool; controlRole?: string }) => Promise<ReadinessResult[]>;
};

const PUBLIC_DB = scratchDatabase("doctor_states_public");
const DB = scratchDatabase("doctor_states");
const OTHER_DB = scratchDatabase("doctor_states_other");
/** A copy of another database, for one test. */
const COPY_DB = scratchDatabase("doctor_states_copy");
const ADMIN = `${ROLE_PREFIX}states_admin`;
const APP = `${ROLE_PREFIX}states_app`;
const OTHER = `${ROLE_PREFIX}states_other`;
const GROUP = `${ROLE_PREFIX}states_group`;
const ROLES = [APP, ADMIN, OTHER, GROUP];
const PASSWORD = "states_pw";
const SCHEMAS = ["public", "tenant_states_a"];
const ALL_SCHEMAS = [...SCHEMAS, "tenant_states_b"];
const HMAC_SECRET = randomBytes(32).toString("hex");

const login = (user: string, database = DB) => urlFor({ user, password: PASSWORD, database });
const suUrl = urlFor({ database: DB });

let base: pg.Client;
let su: pg.Pool;
let admin: pg.Pool;
let app: pg.Pool;
let control: string;

function runCli(args: string[], cli = CLI): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, ["--require", PRELOAD, cli, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "test",
      NO_COLOR: "1",
      DATABASE_URL: "",
      DATABASE_ADMIN_URL: "",
      STRATUM_API_KEY_HMAC_SECRET: HMAC_SECRET,
    },
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const SEPARATE = ["--database-url", login(APP), "--admin-database-url", login(ADMIN)];

function doctor(urls = SEPARATE, extra: string[] = []): { code: number | null; out: string } {
  return runCli(["doctor", "--target", "2.0", ...urls, ...extra]);
}

/** Do each printed statement and command, in the printed order. */
async function doPrinted(out: string): Promise<number> {
  let done = 0;
  for (const line of out.slice(out.indexOf("Readiness for 2.0")).split("\n")) {
    const detail = line.replace(/^ {4}→ /, "");
    const statement = /^(?:Run as a superuser(?: first)?: |the admin role .* run: )?((?:GRANT|REVOKE|ALTER|DROP) .*;)$/.exec(detail);
    const command = /^Run: stratum (.*)$/.exec(detail);
    if (statement) await su.query(statement[1]);
    if (command) {
      const args = command[1]
        .replace("<superuser url>", suUrl)
        .replace("<url of the admin login>", login(ADMIN))
        .split(" ");
      const run = runCli(args);
      expect(run.code, `${detail}\n${run.out}`).toBe(0);
    }
    if (statement || command) done += 1;
  }
  return done;
}

/** Expect that `check` fails, and that the printed actions repair the database. */
async function expectRepair(check: string, urls = SEPARATE, extra: string[] = []): Promise<void> {
  let run = doctor(urls, extra);
  expect(run.out).toMatch(new RegExp(`✗ ${check} `));
  expect(run.code).toBe(1);
  if (BASE_CLI) expect(runCli(["doctor", ...urls]).code).toBe(runCli(["doctor", ...urls], BASE_CLI).code);
  // A check can say that another one must pass first, so a second run can find more.
  for (let i = 0; i < 3 && run.code !== 0; i += 1) {
    expect(await doPrinted(run.out), run.out).toBeGreaterThan(0);
    run = doctor(urls, extra);
  }
  expect(run.code, run.out).toBe(0);
}

async function failures(options: { app?: pg.Pool; admin?: pg.Pool } = {}): Promise<Map<string, string>> {
  const results = await readinessChecks({ pool: options.app ?? app, adminPool: options.admin ?? admin });
  expect(results).toHaveLength(12);
  return new Map(
    results
      .filter((r) => r.status === "fail" && r.label !== "Node.js version")
      .map((r) => [r.label, [r.summary, ...(r.details ?? [])].join("\n")]),
  );
}

const TENANT_TABLES = STRATUM_RLS_TABLES.filter((t) => t !== "regions" && t !== "stratum_security");
/** The check that counts rows of a table. */
const ROW_CHECKS: Record<string, string> = {
  stratum_security: "Legacy switch",
  api_keys: "Legacy key hashes",
  webhooks: "Webhooks",
};

interface Change {
  name: string;
  /** Default: every table with row-level security. */
  tables?: readonly string[];
  /** `t` is the table with its schema. */
  change: (t: string) => string;
}

const newControl = (rest: string) => (t: string) =>
  `DROP POLICY stratum_control_plane ON ${t}; CREATE POLICY stratum_control_plane ON ${t} ${rest}`;

/** A function, because the name of the control role is known only after the setup. */
const tableChanges = (): Change[] => [
  { name: "control policy USING (false)", change: (t) => `ALTER POLICY stratum_control_plane ON ${t} USING (false)` },
  { name: "control policy WITH CHECK (false)", change: (t) => `ALTER POLICY stratum_control_plane ON ${t} WITH CHECK (false)` },
  { name: "control policy for SELECT", change: newControl(`FOR SELECT TO "${control}" USING (true)`) },
  { name: "control policy RESTRICTIVE", change: newControl(`AS RESTRICTIVE TO "${control}" USING (true) WITH CHECK (true)`) },
  { name: "control policy for another role", change: (t) => `ALTER POLICY stratum_control_plane ON ${t} TO "${OTHER}"` },
  { name: "control policy for PUBLIC", change: (t) => `ALTER POLICY stratum_control_plane ON ${t} TO PUBLIC` },
  { name: "control policy missing", change: (t) => `DROP POLICY stratum_control_plane ON ${t}` },
  { name: "row-level security disabled", change: (t) => `ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY` },
  { name: "row-level security not forced", change: (t) => `ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY` },
  { name: "tenant policy changed", tables: TENANT_TABLES, change: (t) => `ALTER POLICY tenant_isolation ON ${t} USING (true)` },
  { name: "tenant policy missing", tables: TENANT_TABLES, change: (t) => `DROP POLICY tenant_isolation ON ${t}` },
];

/** Make the changes of one round in each schema, and return the change of each table. */
async function makeRound(round: number, schemas: readonly string[]): Promise<Map<string, string>> {
  const changes = tableChanges();
  const made = new Map<string, string>();
  for (const [i, table] of STRATUM_RLS_TABLES.entries()) {
    const { name, tables, change } = changes[(i + round) % changes.length];
    if (tables && !tables.includes(table)) continue;
    for (const schema of schemas) await su.query(change(`${schema}.${table}`));
    made.set(table, name);
  }
  return made;
}

/** The names after `schema "<schema>": ` in the details of a check. */
function named(details: string | undefined, schema: string): string[] {
  const start = `schema "${schema}": `;
  return (details ?? "").split("\n").filter((l) => l.startsWith(start)).flatMap((l) => l.slice(start.length).split(", "));
}

const FUNCTIONS = {
  "Control role": ["stratum_legacy_bypass", "stratum_subtree_tenant_ids", "refuse_tenant_parent_cycle", "refuse_tenant_tree_column_change"],
  Migrations: ["update_updated_at_column", "maintain_ancestry_ltree", "propagate_ancestry_ltree", "stratum_apply_control_role"],
};

const applyControl = (schema: string) => `SELECT ${schema}.stratum_apply_control_role('${control}', '${schema}')`;

/** Undo a change of policies, as `db roles` does it. */
async function restoreControl(tables: readonly string[] = []): Promise<void> {
  for (const schema of SCHEMAS) {
    for (const table of tables) await su.query(`DROP POLICY IF EXISTS stratum_control_plane ON ${schema}.${table}`);
  }
  for (const schema of SCHEMAS) await su.query(applyControl(schema));
}

async function setUpPublic(database: string, schema = "public"): Promise<void> {
  await base.query(`CREATE DATABASE "${database}" OWNER "${ADMIN}"`);
  const setup = new pg.Client({ connectionString: urlFor({ database }) });
  await setup.connect();
  await setup.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS ltree`);
  await setup.end();
  const pool = new pg.Pool({ connectionString: login(ADMIN, database), max: 2, options: `-c search_path=${schema},public` });
  try {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await migrate({ pool });
  } finally {
    await pool.end();
  }
  const dbArgs = ["--schema", schema, "--control-role", control, "--admin-role", ADMIN, "--app-role", APP];
  for (const args of [
    ["db", "roles", "--apply", "--database-url", urlFor({ database }), ...dbArgs],
    ["db", "lock", "--schema", schema, "--admin-database-url", login(ADMIN, database)],
  ]) {
    const run = runCli(args);
    expect(run.code, run.out).toBe(0);
  }
}

/**
 * Drop the databases and roles of this test. `force` also ends the sessions that a
 * stopped run left. Do not use it after pool.end(), which returns before the server
 * ends the sessions: a terminated session is an uncaught error in the test process.
 */
async function dropAll(force: boolean): Promise<void> {
  for (const database of [PUBLIC_DB, DB, OTHER_DB, COPY_DB]) {
    await base.query(`DROP DATABASE IF EXISTS "${database}"${force ? " WITH (FORCE)" : ""}`);
  }
  for (const role of ROLES) {
    const exists = await base.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.rows.length > 0) await base.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
  }
}

beforeAll(async () => {
  base = new pg.Client({ connectionString: BASE_URL });
  await base.connect();
  control = await controlRoleName(base);
  await dropAll(true);
  for (const role of ROLES) {
    const kind = role === GROUP ? "NOLOGIN" : `LOGIN PASSWORD '${PASSWORD}'`;
    await base.query(`CREATE ROLE "${role}" ${kind} NOSUPERUSER NOBYPASSRLS`);
  }
  await setUpPublic(PUBLIC_DB);
  await setUpPublic(OTHER_DB, "stratum_states");
  await base.query(`CREATE DATABASE "${DB}" TEMPLATE "${PUBLIC_DB}" OWNER "${ADMIN}"`);
  su = new pg.Pool({ connectionString: suUrl, max: 2 });
  admin = new pg.Pool({ connectionString: login(ADMIN), max: 3 });
  app = new pg.Pool({ connectionString: login(APP), max: 3 });
  for (const schema of ALL_SCHEMAS.slice(1)) {
    const slug = schema.replace("tenant_", "");
    await su.query(
      `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy) VALUES ($1, $1, '/', 'SCHEMA_PER_TENANT')`,
      [slug],
    );
    await admin.query(`CREATE SCHEMA ${schema}`);
  }
  expect((await migrateAllSchemas({ pool: admin })).failed).toEqual([]);
  for (const schema of ALL_SCHEMAS) await su.query(`UPDATE ${schema}.stratum_security SET legacy_guc_bypass = false`);
}, 180_000);

afterAll(async () => {
  for (const pool of [app, admin, su]) await pool?.end();
  await dropAll(false);
  await base.end();
}, 60_000);

describe("stratum doctor --target 2.0 on a correct database", () => {
  it.each([
    ["public only", PUBLIC_DB],
    ["public and two tenant schemas", DB],
    ["one schema with another name", OTHER_DB],
  ])("exits with 0 and passes the 12 checks: %s", (_name, database) => {
    const run = doctor(["--database-url", login(APP, database), "--admin-database-url", login(ADMIN, database)]);
    expect(run.code, run.out).toBe(0);
    expect(run.out.slice(run.out.indexOf("Readiness for 2.0")).match(/✓/g)).toHaveLength(12);
  });

  it.each([
    ["a copy of the table tenants in another schema", "CREATE SCHEMA backup; CREATE TABLE backup.tenants AS TABLE public.tenants"],
    [
      "an application schema with tables config_entries and permission_policies",
      "CREATE SCHEMA shop; CREATE TABLE shop.config_entries (id int); CREATE TABLE shop.permission_policies (id int)",
    ],
    [
      "names of the application in _migrations",
      "INSERT INTO _migrations (name) VALUES ('100_app_users.sql'), ('20240101_init.sql'), ('2024_orders.sql'), ('add-users')",
    ],
  ])("exits with 0 and passes the 12 checks: %s", async (_name, sql) => {
    await base.query(`DROP DATABASE IF EXISTS "${COPY_DB}" WITH (FORCE)`);
    await base.query(`CREATE DATABASE "${COPY_DB}" TEMPLATE "${PUBLIC_DB}" OWNER "${ADMIN}"`);
    const client = new pg.Client({ connectionString: urlFor({ database: COPY_DB }) });
    await client.connect();
    await client.query(sql);
    await client.end();
    const run = doctor(["--database-url", login(APP, COPY_DB), "--admin-database-url", login(ADMIN, COPY_DB)]);
    expect(run.code, run.out).toBe(0);
    expect(run.out.slice(run.out.indexOf("Readiness for 2.0")).match(/✓/g)).toHaveLength(12);
  });

  it("names the schemas that the checks skip because they are on the 2.0 schema", async () => {
    await su.query("INSERT INTO tenant_states_b._migrations (name) VALUES ('100_schema_20.sql')");
    // The 2.0 migration removes this column. A rename lets the test put it back.
    await su.query("ALTER TABLE tenant_states_b.tenants RENAME COLUMN ancestry_ltree TO removed_by_20");
    const run = doctor();
    await su.query("ALTER TABLE tenant_states_b.tenants RENAME COLUMN removed_by_20 TO ancestry_ltree");
    await su.query("DELETE FROM tenant_states_b._migrations WHERE name = '100_schema_20.sql'");
    expect(run.out).toContain('Not checked, because it is on the 2.0 schema: schema "tenant_states_b"');
    expect(run.out).not.toContain("The database is migrated");
    expect(run.code, run.out).toBe(0);
    expect(doctor().out).not.toContain("Not checked, because");
  });

  it.each(STARTING_POINTS.filter((p) => !p.controlRole))("finds the schema of an early release: $name", async (point) => {
    await base.query(`DROP DATABASE IF EXISTS "${COPY_DB}" WITH (FORCE)`);
    await base.query(`CREATE DATABASE "${COPY_DB}"`);
    const connectionString = urlFor({ database: COPY_DB });
    await restoreStoredDatabase(point, connectionString);
    const client = new pg.Client({ connectionString });
    await client.connect();
    const schemas = await stratumSchemas(client);
    await client.end();
    expect(schemas).toEqual(["public"]);
  });

  it("passes with a policy of the application on a Stratum table", async () => {
    await su.query(`CREATE POLICY states_extra ON config_entries FOR SELECT USING (false)`);
    expect([...(await failures()).keys()]).toEqual([]);
    await su.query(`DROP POLICY states_extra ON config_entries`);
  });
});

describe("a change to one Stratum table fails the check, in public and in a tenant schema", () => {
  it("control role: every change to the row-level security of every table", async () => {
    for (let round = 0; round < tableChanges().length; round += 1) {
      const made = await makeRound(round, SCHEMAS);
      const found = await failures();
      for (const schema of SCHEMAS) {
        const tables = named(found.get("Control role"), schema);
        for (const [table, name] of made) expect(tables, `${schema}.${table}: ${name}`).toContain(table);
        for (const [table, label] of Object.entries(ROW_CHECKS)) {
          if (made.has(table)) expect(named(found.get(label), schema), `${label}: ${made.get(table)}`).toEqual([table]);
        }
      }
      await restoreControl(STRATUM_RLS_TABLES);
    }
    expect([...(await failures()).keys()]).toEqual([]);
  }, 60_000);

  it("control role: a missing right of the control role on every table", async () => {
    for (const schema of SCHEMAS) {
      for (const table of STRATUM_RLS_TABLES) await su.query(`REVOKE UPDATE ON ${schema}.${table} FROM "${control}"`);
    }
    const found = named((await failures()).get("Control role"), SCHEMAS[1]);
    expect(found).toEqual([...STRATUM_RLS_TABLES].sort().map((t) => `the control role has no UPDATE right on ${t}`));
    await restoreControl();
  });

  it("migrations: every table, when it is missing", async () => {
    for (const table of STRATUM_TABLES) {
      for (const schema of SCHEMAS) await su.query(`ALTER TABLE ${schema}.${table} RENAME TO states_lost`);
      const found = await failures();
      for (const schema of SCHEMAS) {
        await su.query(`ALTER TABLE ${schema}.states_lost RENAME TO ${table}`);
        expect(named(found.get("Migrations"), schema), table).toEqual([`missing table ${table}`]);
      }
      if (ROW_CHECKS[table]) expect(found.has(ROW_CHECKS[table]), table).toBe(true);
    }
    expect([...(await failures()).keys()]).toEqual([]);
  }, 60_000);
});

describe("a change to a Stratum function fails the check, in public and in a tenant schema", () => {
  it.each(Object.entries(FUNCTIONS).flatMap(([check, names]) => names.map((n) => [n, check] as const)))(
    "%s missing: %s",
    async (name, check) => {
      const args = name === "stratum_apply_control_role" ? "text, text" : "";
      for (const s of SCHEMAS) await su.query(`ALTER FUNCTION ${s}.${name}(${args}) RENAME TO states_lost`);
      const found = await failures();
      for (const s of SCHEMAS) await su.query(`ALTER FUNCTION ${s}.states_lost(${args}) RENAME TO ${name}`);
      expect(found.get(check) ?? "(passed)").toContain(name);
      expect([...(await failures()).keys()]).toEqual([]);
    },
  );

  it("other settings of the functions of the control role", async () => {
    for (const change of ["SET search_path = public", `OWNER TO "${ADMIN}"`, "IMMUTABLE"]) {
      for (const s of SCHEMAS) {
        for (const name of FUNCTIONS["Control role"]) await su.query(`ALTER FUNCTION ${s}.${name}() ${change}`);
      }
      const found = (await failures()).get("Control role") ?? "(passed)";
      for (const name of FUNCTIONS["Control role"]) expect(found, change).toContain(`function ${name} is not as`);
      await restoreControl();
    }
    expect([...(await failures()).keys()]).toEqual([]);
  });
});

describe("a check that counts rows never passes on rows that the login cannot see", () => {
  const addRows = (s: string) => `
    INSERT INTO ${s}.api_keys (key_hash, key_prefix, name, hash_version) VALUES ('states', 'sk_states', 'states', 1);
    INSERT INTO ${s}.webhooks (url, secret_hash, events) VALUES ('https://example.com/states', 'states', ARRAY['tenant.purged']);
    UPDATE ${s}.stratum_security SET legacy_guc_bypass = true`;
  const removeRows = (s: string) => `
    DELETE FROM ${s}.api_keys WHERE key_hash = 'states';
    DELETE FROM ${s}.webhooks WHERE secret_hash = 'states';
    UPDATE ${s}.stratum_security SET legacy_guc_bypass = false`;

  it.each([
    ["the control policy hides them", (t: string) => `ALTER POLICY stratum_control_plane ON ${t} USING (false)`],
    ["the control policy is missing", (t: string) => `DROP POLICY stratum_control_plane ON ${t}`],
    ["a restrictive policy hides them", (t: string) => `CREATE POLICY states_hide ON ${t} AS RESTRICTIVE USING (false)`],
  ])("%s", async (_name, change) => {
    for (const schema of SCHEMAS) {
      await su.query(addRows(schema));
      for (const table of Object.keys(ROW_CHECKS)) await su.query(change(`${schema}.${table}`));
    }
    const hidden = await failures();
    for (const label of Object.values(ROW_CHECKS)) {
      for (const schema of SCHEMAS) expect(hidden.get(label) ?? "(passed)", label).toContain(`schema "${schema}"`);
    }
    await restoreControl();
    const seen = await failures();
    expect([...seen.keys()]).toEqual(["Legacy switch", "Legacy key hashes", "Webhooks"]);
    for (const schema of SCHEMAS) await su.query(removeRows(schema));
    expect([...(await failures()).keys()]).toEqual([]);
  });
});

describe("the policies check covers each object that uses the legacy path", () => {
  it("names a view, and an overload of a Stratum function", async () => {
    await su.query(`
      CREATE VIEW public.states_view AS SELECT 1 AS one WHERE public.stratum_legacy_bypass();
      CREATE FUNCTION public.stratum_subtree_tenant_ids(int) RETURNS text LANGUAGE sql
        AS $$ SELECT current_setting('app.bypass_rls', true) $$`);
    const found = (await failures()).get("Policies") ?? "(passed)";
    expect(found).toContain("view public.states_view");
    expect(found).toContain("function public.stratum_subtree_tenant_ids(integer)");
    await su.query("DROP VIEW public.states_view; DROP FUNCTION public.stratum_subtree_tenant_ids(int)");
    expect([...(await failures()).keys()]).toEqual([]);
  });
});

describe("the printed actions, in the printed order, make the database ready", () => {
  const everyTable = async (change: (t: string) => string, tables: readonly string[], schemas = SCHEMAS) => {
    for (const schema of schemas) for (const table of tables) await su.query(change(`${schema}.${table}`));
  };

  it("every change to the row-level security, the functions and the rights", async () => {
    const made = await makeRound(0, SCHEMAS);
    expect(new Set(made.values()).size).toBe(tableChanges().length);
    for (const schema of SCHEMAS) {
      await su.query(`ALTER FUNCTION ${schema}.stratum_legacy_bypass() OWNER TO "${ADMIN}"`);
      await su.query(`REVOKE UPDATE ON ${schema}.roles FROM "${control}"`);
    }
    await expectRepair("Control role");
  }, 60_000);

  it("control policies for another role in two schemas: every DROP POLICY comes before the first command", async () => {
    const change = (t: string) => `ALTER POLICY stratum_control_plane ON ${t} TO "${OTHER}"`;
    await everyTable(change, ["tenants", "webhooks"], ALL_SCHEMAS);
    const lines = doctor().out.split("\n");
    const lastDrop = Math.max(...lines.map((l, i) => (l.includes("DROP POLICY") ? i : -1)));
    expect(lines.filter((l) => l.includes("DROP POLICY"))).toHaveLength(6);
    expect(lastDrop).toBeLessThan(lines.findIndex((l) => l.includes("Run: stratum db roles")));
    await expectRepair("Control role");
  }, 60_000);

  it("a missing table: names it, says to restore it, and passes when it is back", async () => {
    await su.query("ALTER TABLE tenant_states_a.tenants RENAME TO tenants_lost");
    const run = doctor();
    expect(run.code).toBe(1);
    expect(run.out).toContain('schema "tenant_states_a": missing table tenants');
    expect(run.out).toContain("Restore each object from a backup");
    await su.query("ALTER TABLE tenant_states_a.tenants_lost RENAME TO tenants");
    expect(doctor().code).toBe(0);
  });

  it("the application login as the control role", async () => {
    await everyTable((t) => `ALTER POLICY stratum_control_plane ON ${t} TO "${APP}"`, STRATUM_RLS_TABLES, ALL_SCHEMAS);
    const run = doctor();
    expect(run.out).toContain(`--control-role ${control} `);
    expect(run.out).not.toContain(`--control-role ${APP}`);
    await expectRepair("Control role");
    expect(doctor().out).toMatch(/✓ App role /);
  }, 60_000);

  it("the application login in --control-role", () => {
    const run = doctor(SEPARATE, ["--control-role", APP]);
    expect(run.out).toMatch(/✗ Control role /);
    expect(run.out).toContain("must not be the control role");
    expect(run.out).not.toContain(`Run: stratum db roles --apply --schema public --control-role ${APP}`);
  });

  it("the application login as a member of the control role", async () => {
    await su.query(`GRANT "${control}" TO "${APP}"`);
    await expectRepair("Control role");
  }, 60_000);

  it("the application login as a member through another role, with another grantor", async () => {
    await su.query(`GRANT "${control}" TO "${ADMIN}" WITH ADMIN OPTION; GRANT "${control}" TO "${GROUP}"`);
    await su.query(`GRANT "${GROUP}" TO "${APP}"`);
    await admin.query(`GRANT "${control}" TO "${APP}"`);
    await expectRepair("Control role");
    await su.query(`REVOKE "${control}" FROM "${GROUP}"; REVOKE ADMIN OPTION FOR "${control}" FROM "${ADMIN}"`);
  }, 60_000);

  it("the application login as a member of the admin login: prints no GRANT before the membership ends", async () => {
    await su.query(`REVOKE "${control}" FROM "${ADMIN}"; GRANT "${ADMIN}" TO "${APP}"`);
    await su.query("ALTER TABLE webhooks OWNER TO CURRENT_USER");
    const run = doctor();
    expect(run.code).toBe(1);
    expect(run.out).toContain(`REVOKE ${ADMIN} FROM ${APP}`);
    expect(run.out).not.toContain("GRANT ");
    expect(run.out).not.toContain("OWNER TO");
    expect(run.out).not.toContain("--admin-role stratum");
    await expectRepair("Admin login");
  }, 60_000);

  it("the application login as the admin login", async () => {
    const run = doctor(["--database-url", login(ADMIN), "--admin-database-url", login(ADMIN)]);
    expect(run.out).toMatch(/✗ Control role /);
    expect(run.out).toContain("must be a login of its own");
  });

  it("a Stratum function with another owner", async () => {
    for (const s of SCHEMAS) await su.query(`ALTER FUNCTION ${s}.maintain_ancestry_ltree() OWNER TO CURRENT_USER`);
    await expectRepair("Owner");
  }, 60_000);

  it("one URL: prints no statement that gives a right to its login", async () => {
    await su.query("ALTER TABLE webhooks OWNER TO CURRENT_USER");
    await su.query(`REVOKE TEMPORARY ON DATABASE "${DB}" FROM PUBLIC, "${ADMIN}"`);
    for (const user of [ADMIN, APP]) {
      const run = doctor(["--database-url", login(user)]);
      expect(run.code).toBe(1);
      expect(run.out).toContain("--admin-database-url");
      expect(run.out).not.toMatch(/GRANT |OWNER TO|--admin-role stratum/);
    }
    await expectRepair("Owner");
    await su.query(`GRANT TEMPORARY ON DATABASE "${DB}" TO PUBLIC`);
  }, 60_000);

  it("an admin login without the TEMPORARY privilege", async () => {
    await su.query(`REVOKE TEMPORARY ON DATABASE "${DB}" FROM PUBLIC, "${ADMIN}"`);
    const run = doctor();
    expect(run.out).toContain("TEMPORARY privilege");
    expect(run.out).toContain(`GRANT TEMPORARY ON DATABASE "${DB}" TO "${ADMIN}";`);
    expect(run.out).not.toContain("Pass --admin-database-url");
    await expectRepair("Control role");
    await su.query(`GRANT TEMPORARY ON DATABASE "${DB}" TO PUBLIC`);
  }, 60_000);

  it("a control role that can log in", async () => {
    await su.query(`ALTER ROLE "${control}" LOGIN`);
    await expectRepair("Control role");
  }, 60_000);
});
