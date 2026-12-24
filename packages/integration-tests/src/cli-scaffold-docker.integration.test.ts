import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Stratum, inspectRoleModel, migrate } from "@stratum-hq/lib";
import {
  APP_READ_TABLES,
  BASE_URL,
  ROLE_PREFIX,
  dropTestRole,
  errorCode,
  scratchDatabase,
  urlFor,
} from "./helpers/role-model.js";

/**
 * Runs the init SQL of each Docker setup against real PostgreSQL, the way the
 * postgres image runs it: once, as the bootstrap superuser. The files are
 * docker/init-db.sql, examples/compose.yaml (the compose file of the quick
 * start) and the stratum-init-db.sql that `stratum scaffold docker` writes. Roles are cluster-wide, so the test renames the roles and the
 * database before it applies a file. It then migrates as the admin login, as the
 * control plane does with DATABASE_ADMIN_URL, and creates a table of the
 * application as the superuser, as a migration with DATABASE_SUPERUSER_URL does.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../../cli/dist/index.js");

function runCli(args: string[]): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "test", NO_COLOR: "1", DATABASE_ADMIN_URL: "" },
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

/** The stratum-init-db.sql that `stratum scaffold docker` writes. */
function scaffoldedSql(): string {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-scaffold-docker-"));
  try {
    const scaffolded = runCli(["scaffold", "docker", "--out", outDir]);
    expect(scaffolded.code, scaffolded.out).toBe(0);
    return fs.readFileSync(path.join(outDir, "stratum-init-db.sql"), "utf8");
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** docker/init-db.sql without its psql command: the client is already on the database. */
function repositorySql(): string {
  return fs.readFileSync(path.resolve(__dirname, "../../../docker/init-db.sql"), "utf8").replace(/^\\c .*$/m, "");
}

/** The SQL of examples/compose.yaml: the indented text below `content: |`. */
function examplesSql(): string {
  const compose = fs.readFileSync(path.resolve(__dirname, "../../../examples/compose.yaml"), "utf8");
  return compose.split(/^ {4}content: \|\n/m)[1].replace(/^ {6}/gm, "");
}

const DOCKER = { admin: "stratum_dev", app: "stratum_dev" };

describe.each([
  { source: "stratum scaffold docker: stratum-init-db.sql", key: "dk", read: scaffoldedSql, passwords: DOCKER },
  { source: "docker/init-db.sql", key: "rp", read: repositorySql, passwords: DOCKER },
  { source: "examples/compose.yaml", key: "ex", read: examplesSql, passwords: { admin: "admin_dev", app: "app_dev" } },
])("$source", ({ key, read, passwords }) => {
  const DB = scratchDatabase(`cli_scaffold_docker_${key}`);
  const CONTROL = `${ROLE_PREFIX}${key}_control`;
  const ADMIN = `${ROLE_PREFIX}${key}_admin`;
  const APP = `${ROLE_PREFIX}${key}_app`;
  const suUrl = urlFor({ database: DB });
  const adminUrl = urlFor({ user: ADMIN, password: passwords.admin, database: DB });
  const appUrl = urlFor({ user: APP, password: passwords.app, database: DB });

  let su: pg.Client;
  let suPool: pg.Pool;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;

  beforeAll(async () => {
    su = new pg.Client({ connectionString: BASE_URL });
    await su.connect();
    const superuser = (await su.query("SELECT current_user AS me")).rows[0].me as string;
    const sql = read()
      .replace(/\bstratum_control\b/g, CONTROL)
      .replace(/\bstratum_admin\b/g, ADMIN)
      .replace(/\bstratum_app\b/g, APP)
      .replace(/ON DATABASE stratum\b/g, `ON DATABASE "${DB}"`)
      .replace(/FOR ROLE (stratum|postgres)\b/g, `FOR ROLE "${superuser}"`);
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const role of [APP, ADMIN, CONTROL]) await dropTestRole(su, role);
    await su.query(`CREATE DATABASE "${DB}"`);
    suPool = new pg.Pool({ connectionString: suUrl, max: 2 });
    await suPool.query(sql);

    adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: appUrl, max: 2 });
    await migrate({ pool: adminPool, controlRole: CONTROL });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    await suPool?.end();
    await su?.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const role of [APP, ADMIN, CONTROL]) await dropTestRole(su, role);
    await su?.end();
  });

  it("creates a NOLOGIN control role and two logins without SUPERUSER or BYPASSRLS", async () => {
    const res = await suPool.query(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole
         FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
      [[CONTROL, ADMIN, APP]],
    );
    expect(res.rows).toEqual(
      [
        { rolname: ADMIN, rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false },
        { rolname: APP, rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false },
        { rolname: CONTROL, rolcanlogin: false, rolsuper: false, rolbypassrls: false, rolcreaterole: false },
      ].sort((a, b) => a.rolname.localeCompare(b.rolname)),
    );
  });

  it("lets the admin login migrate and apply the control role, and owns the Stratum tables", async () => {
    const report = await inspectRoleModel({ appPool, adminPool, controlRole: CONTROL });
    expect(report.migrated).toBe(true);
    expect(report.hardeningActive).toBe(true);
    expect(report.adminIssues).toEqual([]);
    const owner = await suPool.query("SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'tenants'");
    expect(owner.rows[0].tableowner).toBe(ADMIN);
  });

  it("gives the application login no membership and no privilege on the Stratum tables", async () => {
    const member = await suPool.query("SELECT pg_has_role($1, $2, 'MEMBER') AS m", [APP, CONTROL]);
    expect(member.rows[0].m).toBe(false);
    const privileged = await suPool.query(
      `SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND (has_table_privilege($1, c.oid, 'SELECT') OR has_table_privilege($1, c.oid, 'INSERT')
               OR has_table_privilege($1, c.oid, 'UPDATE') OR has_table_privilege($1, c.oid, 'DELETE'))`,
      [APP],
    );
    expect(privileged.rows).toEqual([]);
    expect(await errorCode(() => appPool.query("SELECT 1 FROM api_keys"))).toBe("42501");
  });

  it("grants the read list, and nothing else, with the db roles command the file names", async () => {
    const res = runCli([
      "db", "roles", "--apply", "--database-url", suUrl,
      "--admin-role", ADMIN, "--app-role", APP, "--control-role", CONTROL,
    ]);
    expect(res.code, res.out).toBe(0);
    for (const table of APP_READ_TABLES) {
      const ok = await suPool.query("SELECT has_table_privilege($1, $2, 'SELECT') AS ok", [APP, `public.${table}`]);
      expect({ table, ok: ok.rows[0].ok }).toEqual({ table, ok: true });
    }
    expect(await errorCode(() => appPool.query("SELECT 1 FROM api_keys"))).toBe("42501");
    expect(await errorCode(() => appPool.query("INSERT INTO tenants (name, slug, ancestry_path) VALUES ('x', 'x', 'x')"))).toBe("42501");
  });

  it("lets the application login read and write a table that the superuser creates", async () => {
    await suPool.query(`
      CREATE TABLE orders (id SERIAL PRIMARY KEY, tenant_id UUID NOT NULL REFERENCES tenants (id));
      ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
      ALTER TABLE orders FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON orders
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
      CREATE INDEX orders_tenant_id_idx ON orders (tenant_id);
    `);
    const granted = await suPool.query(
      `SELECT p, has_table_privilege($1, 'public.orders', p) AS ok
         FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p`,
      [APP],
    );
    expect(granted.rows.filter((r) => r.ok).map((r) => r.p)).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
    const sequence = await suPool.query("SELECT has_sequence_privilege($1, 'public.orders_id_seq', 'USAGE') AS ok", [APP]);
    expect(sequence.rows[0].ok).toBe(true);
  });

  it("applies the row-level security of that table to the application login", async () => {
    const stratum = new Stratum({ adminPool, pool: appPool, controlRole: CONTROL });
    const [a, b] = [
      (await stratum.createTenant({ name: "A", slug: "a" })).id,
      (await stratum.createTenant({ name: "B", slug: "b" })).id,
    ];
    await suPool.query("INSERT INTO orders (tenant_id) VALUES ($1), ($2)", [a, b]);
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [a]);
      await client.query("INSERT INTO orders (tenant_id) VALUES ($1)", [a]);
      const rows = await client.query("SELECT DISTINCT tenant_id FROM orders");
      expect(rows.rows).toEqual([{ tenant_id: a }]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await appPool.query("SELECT * FROM orders")).rows).toEqual([]);
  });

  it("does not let the application login create, truncate, alter or own anything", async () => {
    for (const statement of [
      "CREATE TABLE mine (id INT)",
      "CREATE TABLE public.mine (id INT)",
      "CREATE SCHEMA mine",
      "TRUNCATE orders",
      "ALTER TABLE orders DISABLE ROW LEVEL SECURITY",
      "DROP TABLE orders",
    ]) {
      expect({ statement, code: await errorCode(() => appPool.query(statement)) }).toEqual({ statement, code: "42501" });
    }
    const creatable = await suPool.query(
      "SELECT nspname FROM pg_namespace WHERE has_schema_privilege($1, oid, 'CREATE')",
      [APP],
    );
    expect(creatable.rows).toEqual([]);
    const owned = await suPool.query(
      "SELECT 1 FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass AND refobjid = $1::regrole AND deptype = 'o'",
      [APP],
    );
    expect(owned.rows).toEqual([]);
  });

  it("passes stratum doctor", () => {
    const res = runCli([
      "doctor", "--database-url", appUrl, "--admin-database-url", adminUrl, "--control-role", CONTROL,
    ]);
    expect(res.code, res.out).toBe(0);
    expect(res.out).toContain("Not a member or owner; no writes or credential reads");
  });
});
