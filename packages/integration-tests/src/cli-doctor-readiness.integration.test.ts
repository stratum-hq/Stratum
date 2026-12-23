import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, migrateAllSchemas } from "@stratum-hq/lib";
import {
  BASE_URL,
  ROLE_PREFIX,
  controlRoleName,
  scratchDatabase,
  urlFor,
} from "./helpers/role-model.js";

/**
 * `stratum doctor --target 2.0` on a real database. Each test creates the
 * state that one readiness check refuses, does the action that the output
 * names, and expects exit code 0.
 *
 * STRATUM_IT_BASE_CLI can name the CLI of the previous release. The test then
 * also expects that release to give the exit code of `doctor` without
 * --target.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../../cli/dist/index.js");
const BASE_CLI = process.env.STRATUM_IT_BASE_CLI;
const PRELOAD = path.resolve(__dirname, "helpers/node-version.cjs");

const DB = scratchDatabase("doctor_readiness");
const ADMIN = `${ROLE_PREFIX}ready_admin`;
const APP = `${ROLE_PREFIX}ready_app`;
const AUDITOR = `${ROLE_PREFIX}ready_auditor`;
/** A login whose name needs quotes in SQL. */
const ODD_LOGIN = `${ROLE_PREFIX}Ready "Ops" login`;
const PASSWORD = "readiness_pw";
const TENANT_SCHEMA = "tenant_ready";
/** A schema whose name needs quotes in SQL. */
const ODD_SCHEMA = 'Ready "Odd" schema';
const HMAC_SECRET = randomBytes(32).toString("hex");
const KEY_HASH = "0123456789abcdef".repeat(4);
const WEBHOOK_SECRET = "whsec_readiness_do_not_print";

const suUrl = urlFor({ database: DB });
const adminUrl = urlFor({ user: ADMIN, password: PASSWORD, database: DB });
const appUrl = urlFor({ user: APP, password: PASSWORD, database: DB });

let base: pg.Client;
let su: pg.Pool;
let admin: pg.Pool;
let control: string;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Drop a role of this test. The database that held its objects is gone. */
async function dropRole(role: string): Promise<void> {
  const exists = await base.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
  if (exists.rows.length === 0) return;
  await base.query(`DROP OWNED BY ${quote(role)}`);
  await base.query(`DROP ROLE ${quote(role)}`);
}

interface Run {
  code: number | null;
  out: string;
}

function runCli(args: string[], env: Record<string, string> = {}, cli = CLI): Run {
  const res = spawnSync(process.execPath, ["--require", PRELOAD, cli, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "test",
      NO_COLOR: "1",
      DATABASE_URL: "",
      DATABASE_ADMIN_URL: "",
      STRATUM_API_KEY_HMAC_SECRET: HMAC_SECRET,
      ...env,
    },
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const DOCTOR = ["doctor", "--database-url", appUrl, "--admin-database-url", adminUrl];

function doctor(extra: string[] = ["--target", "2.0"], env: Record<string, string> = {}, args = DOCTOR): Run {
  return runCli([...args, ...extra], env);
}

/** The lines of one readiness check: its status line, then its details. */
function check(out: string, label: string): string {
  const lines = out.slice(out.indexOf("Readiness for 2.0")).split("\n");
  const start = lines.findIndex((l) => l.slice(4).startsWith(label.padEnd(30)));
  if (start === -1) return `(no line for ${label})\n${out}`;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => !l.startsWith("    →"));
  return [lines[start], ...rest.slice(0, end === -1 ? rest.length : end)].join("\n");
}

/** The details of a check, without the arrow. */
function details(out: string, label: string): string[] {
  return check(out, label)
    .split("\n")
    .slice(1)
    .map((l) => l.replace(/^ {4}→ /, ""));
}

function expectPass(run: Run, label: string): void {
  expect(check(run.out, label), run.out).toMatch(/^ {2}✓/);
}

function expectFail(run: Run, label: string): void {
  expect(check(run.out, label), run.out).toMatch(/^ {2}✗/);
  expect(run.code, run.out).toBe(1);
}

function expectReady(args = DOCTOR): void {
  const run = doctor(undefined, {}, args);
  expect(run.out).not.toContain("✗");
  expect(run.code, run.out).toBe(0);
}

/** Without --target, the failure is a warning and the exit code does not change. */
function expectWarning(label: string): void {
  const run = doctor([]);
  expect(check(run.out, label), run.out).toMatch(/^ {2}⚠/);
  expect(run.code, run.out).toBe(0);
  if (BASE_CLI) expect(runCli(DOCTOR, {}, BASE_CLI).code).toBe(run.code);
}

/** Run a `stratum ...` command that the output printed, with its placeholders filled. */
function runPrinted(command: string): void {
  const args = command
    .replace(/^Run: stratum /, "")
    .split(" ")
    .map((a) => (a === "<superuser" ? suUrl : a === "<url" ? adminUrl : a))
    .filter((a) => !["url>", "of", "the", "admin", "login>"].includes(a));
  const run = runCli(args);
  expect(run.code, run.out).toBe(0);
}

/** A pool of the admin login that creates its objects in `schema`. */
function adminPoolIn(schema: string): pg.Pool {
  const searchPath = `${quote(schema)},public`.replace(/[\\ ]/g, "\\$&");
  return new pg.Pool({ connectionString: adminUrl, max: 2, options: `-c search_path=${searchPath}` });
}

beforeAll(async () => {
  base = new pg.Client({ connectionString: BASE_URL });
  await base.connect();
  control = await controlRoleName(base);
  await base.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  for (const role of [APP, ADMIN, AUDITOR, ODD_LOGIN]) {
    await dropRole(role);
    await base.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  await base.query(`CREATE DATABASE "${DB}" OWNER "${ADMIN}"`);
  su = new pg.Pool({ connectionString: suUrl, max: 2 });
  await su.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);
  await su.query(`CREATE EXTENSION IF NOT EXISTS ltree`);
  admin = new pg.Pool({ connectionString: adminUrl, max: 2 });
  await migrate({ pool: admin });
  const roles = runCli(["db", "roles", "--apply", "--database-url", suUrl, "--admin-role", ADMIN, "--app-role", APP]);
  expect(roles.code, roles.out).toBe(0);
  const lock = runCli(["db", "lock", "--admin-database-url", adminUrl]);
  expect(lock.code, lock.out).toBe(0);
}, 180_000);

afterAll(async () => {
  await admin?.end();
  await su?.end();
  // Not WITH (FORCE): pool.end() returns before the server ends the sessions, and a
  // terminated session is an uncaught error in the test process. DROP waits for them.
  await base.query(`DROP DATABASE IF EXISTS "${DB}"`);
  for (const role of [APP, ADMIN, AUDITOR, ODD_LOGIN]) await dropRole(role);
  await base.end();
});

describe("stratum doctor --target 2.0 on one schema", () => {
  it("passes every check on a database that is ready", () => {
    // An unrelated table of the application with the name tenants is not a Stratum schema.
    expectReady();
    const run = doctor();
    expect(run.out).not.toContain("Could not run");
    expect(run.out.match(/Readiness for 2\.0[\s\S]*?═/)![0].match(/✓/g)).toHaveLength(12);
  });

  it("does not take a table tenants of the application for a Stratum schema", async () => {
    await su.query(`CREATE SCHEMA billing; CREATE TABLE billing.tenants (id uuid, name text)`);
    expectReady();
    const run = doctor();
    expectPass(run, "Migrations");
    expect(run.out).not.toContain("billing");
  });

  it("refuses an unknown target with exit code 2 and the valid values", () => {
    for (const extra of [["--target", "3.0"], ["--target"]]) {
      const run = doctor(extra);
      expect(run.out).toContain("Valid values: 2.0");
      expect(run.code).toBe(2);
    }
  });

  it("fails the Node.js check below 22.12", () => {
    const run = doctor(undefined, { STRATUM_IT_NODE_VERSION: "22.11.0" });
    expectFail(run, "Node.js version");
  });

  it("migrations: fails on a missing migration and passes after migrate()", async () => {
    await su.query("DELETE FROM _migrations WHERE name = '033_api_keys_tenant_index.sql'");
    const run = doctor();
    expectFail(run, "Migrations");
    expect(check(run.out, "Migrations")).toContain('schema "public": missing 033_api_keys_tenant_index.sql');
    expect(check(run.out, "Migrations")).toContain("call migrate()");
    expectWarning("Migrations");
    await migrate({ pool: admin });
    expectReady();
  });

  it("migrations: names a migration that it does not know, and knows 002_sort_order.sql", async () => {
    await su.query("INSERT INTO _migrations (name) VALUES ('002_sort_order.sql')");
    expectReady();
    await su.query("INSERT INTO _migrations (name) VALUES ('036_from_the_future.sql')");
    const run = doctor();
    expectFail(run, "Migrations");
    expect(check(run.out, "Migrations")).toContain("Use a newer release");
    expect(check(run.out, "Migrations")).toContain("036_from_the_future.sql");
    await su.query("DELETE FROM _migrations WHERE name IN ('002_sort_order.sql', '036_from_the_future.sql')");
  });

  it("admin login: prints the GRANT that repairs the login", async () => {
    await su.query(`REVOKE ${quote(control)} FROM ${quote(ADMIN)}`);
    const run = doctor();
    expectFail(run, "Admin login");
    // A login without the control role cannot read the keys or the webhooks.
    expectFail(run, "Legacy key hashes");
    expectFail(run, "Webhooks");
    expectWarning("Admin login");
    await su.query(/run: (GRANT .*;)/.exec(check(run.out, "Admin login"))![1]);
    expectReady();
  });

  it("owner: prints the statements that change the owner", async () => {
    await su.query("ALTER TABLE webhooks OWNER TO CURRENT_USER");
    await su.query("ALTER TABLE _migrations OWNER TO CURRENT_USER");
    const run = doctor();
    expectFail(run, "Owner");
    const statements = details(run.out, "Owner").filter((l) => l.startsWith("ALTER TABLE"));
    expect(statements).toHaveLength(2);
    expectWarning("Owner");
    for (const statement of statements) await su.query(statement);
    expectReady();
  });

  it("admin login and owner: quotes a login name", async () => {
    const url = urlFor({ user: ODD_LOGIN, password: PASSWORD, database: DB });
    const args = ["doctor", "--database-url", appUrl, "--admin-database-url", url];
    const before = doctor(undefined, {}, args);
    expectFail(before, "Admin login");
    await su.query(/run: (GRANT .*;)/.exec(check(before.out, "Admin login"))![1]);
    const after = doctor(undefined, {}, args);
    for (const statement of details(after.out, "Owner").filter((l) => l.startsWith("ALTER "))) {
      await su.query(statement);
    }
    expectReady(args);
    await su.query(`REASSIGN OWNED BY ${quote(ODD_LOGIN)} TO ${quote(ADMIN)}`);
    await su.query(`REVOKE ${quote(control)} FROM ${quote(ODD_LOGIN)}`);
    expectReady();
  });

  it("admin login: prints no statement for the login of --database-url", () => {
    const args = ["doctor", "--database-url", appUrl, "--admin-database-url", appUrl];
    const run = doctor(undefined, {}, args);
    for (const label of ["Admin login", "Owner"]) {
      expectFail(run, label);
      expect(check(run.out, label)).toContain("must be a login of its own");
      expect(check(run.out, label)).toContain("https://docs.stratum-hq.org/guides/hardening-roles/");
    }
    expect(run.out).not.toContain("GRANT");
    expect(run.out).not.toContain("ALTER TABLE");
    expect(run.out).not.toContain(`--admin-role ${APP}`);
  });

  it("integrity: names the object and passes after its removal", async () => {
    await su.query('CREATE RULE "Ready Rule" AS ON INSERT TO regions DO ALSO NOTIFY ready');
    const run = doctor();
    expectFail(run, "Integrity");
    expect(check(run.out, "Integrity")).toContain('schema "public": rule "Ready Rule" on regions');
    expectWarning("Integrity");
    await su.query('DROP RULE "Ready Rule" ON regions');
    expectReady();
  });

  it("legacy switch: prints the db lock command", () => {
    expect(runCli(["db", "unlock", "--admin-database-url", adminUrl]).code).toBe(0);
    const run = doctor();
    expectFail(run, "Legacy switch");
    expectWarning("Legacy switch");
    runPrinted(details(run.out, "Legacy switch")[0]);
    expectReady();
  });

  it("policies: names each policy and function of the application in any schema", async () => {
    await su.query(`
      CREATE SCHEMA "Ready App";
      CREATE TABLE "Ready App"."Order ""Lines""" (id int);
      CREATE POLICY "Ops can ""see""" ON "Ready App"."Order ""Lines"""
        USING (current_setting('app.bypass_rls', true) = 'on');
      CREATE POLICY ops_call ON "Ready App"."Order ""Lines""" USING (public.stratum_legacy_bypass());
      CREATE FUNCTION "Ready App"."Is Ops"() RETURNS boolean LANGUAGE plpgsql
        AS $$ BEGIN RETURN public.stratum_legacy_bypass(); END $$;
      CREATE FUNCTION public.ready_atomic() RETURNS text LANGUAGE sql
        BEGIN ATOMIC SELECT current_setting('app.bypass_rls', true); END;
      CREATE FUNCTION public.ready_config() RETURNS int LANGUAGE sql
        SET app.bypass_rls = 'on' AS 'SELECT 1';
    `);
    const run = doctor();
    expectFail(run, "Policies");
    const objects = details(run.out, "Policies").slice(1);
    expect(objects).toHaveLength(5);
    expect(objects).toContain('policy "Ops can ""see""" on "Ready App"."Order ""Lines"""');
    expectWarning("Policies");
    for (const object of objects) await su.query(`DROP ${object}`);
    expectReady();
  });

  it("legacy key hashes: counts the keys and never prints a hash", async () => {
    await su.query(
      "INSERT INTO api_keys (key_hash, key_prefix, name, hash_version) VALUES ($1, 'sk_old', 'old', 1)",
      [KEY_HASH],
    );
    const run = doctor();
    expectFail(run, "Legacy key hashes");
    expect(check(run.out, "Legacy key hashes")).toContain('schema "public": 1 active key(s)');
    expect(check(run.out, "Legacy key hashes")).toContain("#api-key-hashes");
    expect(run.out).not.toContain(KEY_HASH);
    expect(run.out).not.toContain(PASSWORD);
    expectWarning("Legacy key hashes");
    // Without the variable, the CLI cannot know if the application has a secret.
    const unset = doctor(undefined, { STRATUM_API_KEY_HMAC_SECRET: "" });
    expectFail(unset, "Legacy key hashes");
    expect(check(unset.out, "Legacy key hashes")).toContain(
      "Set STRATUM_API_KEY_HMAC_SECRET to the value that the application uses, and run this command again",
    );
    await su.query("UPDATE api_keys SET revoked_at = now() WHERE key_hash = $1", [KEY_HASH]);
    expectReady();
    expectPass(doctor(undefined, { STRATUM_API_KEY_HMAC_SECRET: "" }), "Legacy key hashes");
  });

  it("path column: names the objects that use ancestry_ltree", async () => {
    await su.query(`
      CREATE VIEW public."Ready ""Paths""" AS SELECT ancestry_ltree FROM tenants;
      CREATE INDEX "Ready Index" ON tenants (ancestry_ltree);
    `);
    const run = doctor();
    expectFail(run, "Path column");
    const objects = details(run.out, "Path column").slice(1).map((l) => l.replace('schema "public": ', ""));
    expect(objects).toEqual(['index public."Ready Index"', 'view public."Ready ""Paths"""']);
    expectWarning("Path column");
    for (const object of objects) await su.query(`DROP ${object}`);
    expectReady();
  });

  it("webhooks: names the webhooks and never prints a secret", async () => {
    const res = await su.query<{ id: string }>(
      `INSERT INTO webhooks (url, secret_hash, events) VALUES ('https://example.com/hook', $1, ARRAY['tenant.purged', 'tenant.created']) RETURNING id`,
      [WEBHOOK_SECRET],
    );
    const { id } = res.rows[0];
    const run = doctor();
    expectFail(run, "Webhooks");
    expect(check(run.out, "Webhooks")).toContain(`schema "public": webhook ${id}`);
    expect(run.out).not.toContain(WEBHOOK_SECRET);
    expectWarning("Webhooks");
    await su.query("UPDATE webhooks SET events = array_remove(events, 'tenant.purged') WHERE id = $1", [id]);
    expectReady();
  });
});

describe("stratum doctor --target 2.0 when a check cannot run", () => {
  it("fails for the application login alone and names --admin-database-url", () => {
    const args = ["doctor", "--database-url", appUrl];
    const run = doctor(undefined, {}, args);
    for (const label of ["Migrations", "Admin login", "Owner", "Legacy switch", "Legacy key hashes", "Webhooks"]) {
      expectFail(run, label);
      expect(check(run.out, label)).toContain("--admin-database-url");
    }
    // A GRANT to the application login would remove its tenant isolation.
    expect(run.out).not.toContain("GRANT");
    expect(run.out).not.toContain("ALTER TABLE");
    expectFail(doctor(undefined, { STRATUM_API_KEY_HMAC_SECRET: "" }, args), "Legacy key hashes");
  });

  it("fails a check without the privilege that it needs", async () => {
    await su.query(`REVOKE SELECT ON webhooks FROM ${quote(control)}`);
    await su.query(`GRANT ${quote(control)} TO ${quote(AUDITOR)}`);
    const url = urlFor({ user: AUDITOR, password: PASSWORD, database: DB });
    const run = doctor(undefined, {}, ["doctor", "--database-url", appUrl, "--admin-database-url", url]);
    expectFail(run, "Webhooks");
    expect(check(run.out, "Webhooks")).toContain("permission denied");
    await su.query(`GRANT SELECT ON webhooks TO ${quote(control)}`);
    await su.query(`REVOKE ${quote(control)} FROM ${quote(AUDITOR)}`);
    expectReady();
  });
});

describe("stratum doctor --target 2.0 on a tenant schema", () => {
  beforeAll(async () => {
    await su.query(
      `INSERT INTO tenants (name, slug, ancestry_path, isolation_strategy) VALUES ('Ready', 'ready', '/', 'SCHEMA_PER_TENANT')`,
    );
    await admin.query(`CREATE SCHEMA ${TENANT_SCHEMA}`);
    const result = await migrateAllSchemas({ pool: admin });
    expect(result.failed).toEqual([]);
  }, 120_000);

  it("names the schema of a failed check", () => {
    const run = doctor();
    expectFail(run, "Legacy switch");
    expect(check(run.out, "Legacy switch")).toContain(`Failed in schema "${TENANT_SCHEMA}"`);
    runPrinted(details(run.out, "Legacy switch")[0]);
    expectReady();
  });

  it("migrations: passes after migrateAllSchemas()", async () => {
    await su.query(`DELETE FROM ${TENANT_SCHEMA}._migrations WHERE name = '033_api_keys_tenant_index.sql'`);
    const run = doctor();
    expectFail(run, "Migrations");
    expect(check(run.out, "Migrations")).toContain(`schema "${TENANT_SCHEMA}": missing 033`);
    expectWarning("Migrations");
    await migrateAllSchemas({ pool: admin });
    expectReady();
  });

  it("control role: prints the db roles command", async () => {
    await su.query(`DROP POLICY stratum_control_plane ON ${TENANT_SCHEMA}.tenants`);
    const run = doctor();
    expectFail(run, "Control role");
    expect(check(run.out, "Control role")).toContain(`Failed in schema "${TENANT_SCHEMA}"`);
    expectWarning("Control role");
    const named = doctor(["--target", "2.0", "--control-role", control]);
    expect(details(named.out, "Control role")[0]).toContain(`--control-role ${control}`);
    runPrinted(details(run.out, "Control role")[0]);
    expectReady();
  });

  it("control role: names each table without the policy of the control role", async () => {
    await su.query(`DROP POLICY stratum_control_plane ON ${TENANT_SCHEMA}.config_entries`);
    await su.query(`ALTER POLICY stratum_control_plane ON ${TENANT_SCHEMA}.usage_events TO ${quote(AUDITOR)}`);
    const run = doctor();
    expectFail(run, "Control role");
    expect(check(run.out, "Control role")).toContain(`schema "${TENANT_SCHEMA}": config_entries, usage_events`);
    expectWarning("Control role");
    // db roles refuses a database with two control roles, so the output drops the wrong policy first.
    const lines = details(run.out, "Control role");
    for (const line of lines.filter((l) => l.startsWith("Run as a superuser first: "))) {
      await su.query(line.replace("Run as a superuser first: ", ""));
    }
    runPrinted(lines.find((l) => l.startsWith("Run: stratum"))!);
    expectReady();
  });

  it("policies: reports a Stratum policy that somebody changed to read app.bypass_rls", async () => {
    await su.query(`ALTER POLICY tenant_isolation ON ${TENANT_SCHEMA}.config_entries
      USING (current_setting('app.bypass_rls', true) = 'on')`);
    const run = doctor();
    expectFail(run, "Policies");
    expect(check(run.out, "Policies")).toContain(`policy tenant_isolation on ${TENANT_SCHEMA}.config_entries`);
    expectWarning("Policies");
    runPrinted(details(run.out, "Policies").find((l) => l.startsWith("Run: stratum"))!);
    expectReady();
  });

  it("fails on a query error in one schema and keeps the result of the others", async () => {
    await su.query(`ALTER TABLE ${TENANT_SCHEMA}.webhooks RENAME COLUMN events TO ready_events`);
    const run = doctor();
    expectFail(run, "Webhooks");
    expect(check(run.out, "Webhooks")).toContain(`Failed in schema "${TENANT_SCHEMA}"\n`);
    expect(check(run.out, "Webhooks")).toContain("could not run");
    await su.query(`ALTER TABLE ${TENANT_SCHEMA}.webhooks RENAME COLUMN ready_events TO events`);
    expectReady();
  });
});

describe("stratum doctor --target 2.0 on a schema with a name that needs quotes", () => {
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${quote(ODD_SCHEMA)}`);
    const pool = adminPoolIn(ODD_SCHEMA);
    try {
      await migrate({ pool });
    } finally {
      await pool.end();
    }
  }, 120_000);

  it("prints statements that repair the switch, the owner and the control role", async () => {
    await su.query(`ALTER TABLE ${quote(ODD_SCHEMA)}.webhooks OWNER TO CURRENT_USER`);
    await su.query(`DROP POLICY stratum_control_plane ON ${quote(ODD_SCHEMA)}.tenants`);
    const run = doctor();
    for (const label of ["Legacy switch", "Owner", "Control role"]) expectFail(run, label);
    const statement = (label: string) => /(?:: )?((?:SELECT|UPDATE|ALTER) .*;)$/m.exec(check(run.out, label))![1];
    await su.query(statement("Owner"));
    await su.query(statement("Control role"));
    await admin.query(statement("Legacy switch"));
    expectReady();
  });
});

describe("stratum doctor on Stratum in a schema other than public", () => {
  const otherDb = scratchDatabase("doctor_readiness_schema");
  const schema = "stratum_app";
  const args = [
    "doctor",
    "--database-url",
    urlFor({ user: APP, password: PASSWORD, database: otherDb }),
    "--admin-database-url",
    urlFor({ user: ADMIN, password: PASSWORD, database: otherDb }),
  ];

  beforeAll(async () => {
    const otherSu = urlFor({ database: otherDb });
    const otherAdmin = urlFor({ user: ADMIN, password: PASSWORD, database: otherDb });
    await base.query(`DROP DATABASE IF EXISTS "${otherDb}" WITH (FORCE)`);
    await base.query(`CREATE DATABASE "${otherDb}" OWNER "${ADMIN}"`);
    const setup = new pg.Client({ connectionString: otherSu });
    await setup.connect();
    await setup.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS ltree`);
    await setup.end();
    const pool = new pg.Pool({ connectionString: otherAdmin, max: 2, options: `-c search_path=${schema},public` });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await migrate({ pool });
    } finally {
      await pool.end();
    }
    for (const command of [
      ["db", "roles", "--apply", "--schema", schema, "--database-url", otherSu, "--admin-role", ADMIN, "--app-role", APP],
      ["db", "lock", "--schema", schema, "--admin-database-url", otherAdmin],
    ]) {
      const run = runCli(command);
      expect(run.code, run.out).toBe(0);
    }
  }, 120_000);

  afterAll(async () => {
    await base.query(`DROP DATABASE IF EXISTS "${otherDb}"`);
  });

  it("exits with 0 and says which checks of the public schema were not done", () => {
    const run = doctor(undefined, {}, args);
    expect(run.out).toContain(`read only the public schema, and the Stratum tables are in schema "${schema}"`);
    expect(run.out).not.toContain("✗");
    expect(run.code, run.out).toBe(0);
  });

  it("keeps the output and the exit code of the older checks without --target", () => {
    const run = doctor([], {}, args);
    expect(run.out).toContain("No Stratum tables found; run migrations first");
    expect(run.code, run.out).toBe(1);
    if (BASE_CLI) expect(runCli(args, {}, BASE_CLI).code).toBe(run.code);
  });
});

describe("stratum doctor --target 2.0 on a migrated database", () => {
  it("says that the database is migrated and exits with 0", async () => {
    for (const schema of ["public", TENANT_SCHEMA, ODD_SCHEMA]) {
      await su.query(`INSERT INTO ${quote(schema)}._migrations (name) VALUES ('100_schema_20.sql')`);
      await su.query(`ALTER TABLE ${quote(schema)}.tenants DROP COLUMN ancestry_ltree CASCADE`);
    }
    const run = doctor();
    expect(run.out).toContain("The database is migrated to 2.0.");
    expect(run.code, run.out).toBe(0);
  });
});
