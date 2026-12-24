import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, noopLogger, Stratum } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * `stratum doctor`, `generate api-key` and `migrate --tenant` on Stratum tables
 * in a schema other than public, with a control role of another name. No login
 * has that schema on its search path.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../../cli/dist/index.js");

const DB = scratchDatabase("cli_schema");
const APP = `${ROLE_PREFIX}cli_schema_app`;
const ADMIN = `${ROLE_PREFIX}cli_schema_admin`;
const CONTROL = `${ROLE_PREFIX}cli_schema_control`;
const PASSWORD = "cli_schema_pw";
const UNKNOWN_TENANT = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const appUrl = urlFor({ user: APP, password: PASSWORD, database: DB });
const adminUrl = urlFor({ user: ADMIN, password: PASSWORD, database: DB });

let su: pg.Client;
let suPool: pg.Pool;
let tenantId: string;
let tenantIdB: string;
let tenantIdSpaced: string;

function runCli(args: string[]): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, [CLI, ...args, "--database-url", appUrl], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "test", NO_COLOR: "1", DATABASE_ADMIN_URL: "" },
    input: "y\n",
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const withAdmin = (args: string[]) => runCli([...args, "--admin-database-url", adminUrl]);

/** The output line of a doctor check. */
function line(out: string, label: string): string {
  return out.split("\n").find((l) => l.includes(label)) ?? `(no line for ${label})\n${out}`;
}

/** Installs Stratum in the schema `schema` of the scratch database. */
async function install(schema: string): Promise<void> {
  const quoted = `"${schema}"`;
  await suPool.query(`CREATE SCHEMA ${quoted}`);
  const pool = new pg.Pool({
    connectionString: urlFor({ database: DB }),
    max: 2,
    // A space in the value of an option needs a backslash.
    options: `-c search_path=${quoted.replace(/ /g, "\\ ")}`,
  });
  try {
    await migrate({ pool, controlRole: CONTROL });
    const stratum = new Stratum({ pool, adminPool: pool, controlRole: CONTROL, logger: noopLogger });
    const slug = `cli_${schema.replace(/ /g, "_")}`;
    const { id } = await stratum.createTenant({ name: slug, slug });
    if (schema === "tenancy") tenantId = id;
    else if (schema === "tenancy_b") tenantIdB = id;
    else tenantIdSpaced = id;
  } finally {
    await pool.end();
  }
  await suPool.query(`GRANT USAGE ON SCHEMA ${quoted} TO "${APP}", "${ADMIN}"`);
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
  for (const role of [APP, ADMIN, CONTROL]) await dropTestRole(su, role);
  for (const role of [APP, ADMIN]) {
    await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  await su.query(`CREATE DATABASE "${DB}"`);
  suPool = new pg.Pool({ connectionString: urlFor({ database: DB }), max: 2 });
  await install("tenancy");
  await suPool.query(`GRANT "${CONTROL}" TO "${ADMIN}" WITH INHERIT TRUE, SET TRUE`);
  await suPool.query(`GRANT REFERENCES (id) ON tenancy.tenants TO "${APP}"`);
  // The migration creates an index, which needs CREATE on the schema of the table.
  await suPool.query(`GRANT CREATE ON SCHEMA public TO "${APP}"`);
  await suPool.query(`CREATE TABLE public.cli_schema_notes (id int)`);
  await suPool.query(`INSERT INTO public.cli_schema_notes VALUES (1)`);
  await suPool.query(`ALTER TABLE public.cli_schema_notes OWNER TO "${APP}"`);
}, 120_000);

afterAll(async () => {
  await suPool?.end();
  await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
  for (const role of [APP, ADMIN, CONTROL]) await dropTestRole(su, role);
  await su.end();
});

describe("Stratum tables in a schema other than public", () => {
  it("doctor finds the schema and the control role, and passes", () => {
    const { code, out } = withAdmin(["doctor"]);
    expect(code, out).toBe(0);
    expect(line(out, "Schema tables")).toContain("7/7");
    expect(line(out, "RLS policies")).toContain("filter by tenant");
    expect(line(out, "Stratum policies")).toContain("match");
    expect(line(out, "Application login")).toContain("✓");
    expect(line(out, "Admin role")).toContain(CONTROL);
    expect(line(out, "Tree depth")).toContain("Max depth: 0");
  });

  it("generate api-key writes the key into that schema", async () => {
    const { code, out } = withAdmin(["generate", "api-key", "--name", "cli_schema_key", "--tenant", tenantId]);
    expect(code, out).toBe(0);
    const res = await suPool.query("SELECT tenant_id FROM tenancy.api_keys WHERE name = 'cli_schema_key'");
    expect(res.rows).toEqual([{ tenant_id: tenantId }]);
  });

  it("migrate --tenant needs the admin login and checks that the tenant exists", async () => {
    const without = runCli(["migrate", "cli_schema_notes", "--tenant", tenantId]);
    expect(without.code).toBe(1);
    expect(without.out).toContain("DATABASE_ADMIN_URL");

    const unknown = withAdmin(["migrate", "cli_schema_notes", "--tenant", UNKNOWN_TENANT]);
    expect(unknown.code).toBe(1);
    expect(unknown.out).toContain(`Tenant "${UNKNOWN_TENANT}" does not exist`);

    const done = withAdmin(["migrate", "cli_schema_notes", "--tenant", tenantId]);
    expect(done.code, done.out).toBe(0);
    const fk = await suPool.query(
      "SELECT confrelid::regclass::text AS target FROM pg_constraint WHERE conname = 'fk_cli_schema_notes_tenant_id'",
    );
    expect(fk.rows).toEqual([{ target: "tenancy.tenants" }]);
  });
});

describe("Stratum tables in two schemas", () => {
  beforeAll(async () => {
    await install("tenancy_b");
  }, 120_000);

  it.each([
    ["doctor", ["doctor"]],
    ["generate api-key", ["generate", "api-key"]],
  ])("%s names the schemas and --schema", (_command, args) => {
    const { code, out } = withAdmin(args);
    expect(code).toBe(1);
    expect(out).toContain("tenancy, tenancy_b");
    expect(out).toContain("--schema");
  });

  it("generate api-key writes into the schema that --schema names", async () => {
    const { code, out } = withAdmin(["generate", "api-key", "--name", "cli_schema_b", "--schema", "tenancy_b"]);
    expect(code, out).toBe(0);
    const res = await suPool.query("SELECT 1 FROM tenancy_b.api_keys WHERE name = 'cli_schema_b'");
    expect(res.rows).toHaveLength(1);
  });

  describe("when the two logins have different search paths", () => {
    const searchPath = (role: string, path: string | null) =>
      suPool.query(
        `ALTER ROLE "${role}" IN DATABASE "${DB}" ${path === null ? "RESET search_path" : `SET search_path = ${path}`}`,
      );

    beforeAll(async () => {
      await searchPath(APP, "tenancy, public");
      await searchPath(ADMIN, "tenancy_b");
      await suPool.query(`GRANT REFERENCES (id) ON tenancy_b.tenants TO "${APP}"`);
      await suPool.query(`CREATE TABLE public.cli_schema_other (id int)`);
      await suPool.query(`INSERT INTO public.cli_schema_other VALUES (1)`);
      await suPool.query(`ALTER TABLE public.cli_schema_other OWNER TO "${APP}"`);
    });

    afterAll(async () => {
      await searchPath(APP, null);
      await searchPath(ADMIN, null);
    });

    it.each(["doctor", "health"])("%s warns and names both schemas", (command) => {
      const { code, out } = withAdmin([command]);
      expect(code, out).toBe(0);
      expect(out).toMatch(/finds the Stratum tables in "tenancy".*admin login in "tenancy_b"/);
    });

    it("doctor checks the tables of the schema of the admin login", async () => {
      await suPool.query("ALTER TABLE tenancy_b.tenants NO FORCE ROW LEVEL SECURITY");
      try {
        const { code, out } = withAdmin(["doctor"]);
        expect(code, out).toBe(1);
        expect(line(out, "Stratum policies")).toContain("✗");
      } finally {
        await suPool.query("ALTER TABLE tenancy_b.tenants FORCE ROW LEVEL SECURITY");
      }
    });

    it("generate api-key writes into the schema of the admin login", async () => {
      const { code, out } = withAdmin(["generate", "api-key", "--name", "cli_schema_paths"]);
      expect(code, out).toBe(0);
      const rows = await suPool.query(
        `SELECT 'tenancy' AS schema FROM tenancy.api_keys WHERE name = 'cli_schema_paths'
          UNION ALL SELECT 'tenancy_b' FROM tenancy_b.api_keys WHERE name = 'cli_schema_paths'`,
      );
      expect(rows.rows).toEqual([{ schema: "tenancy_b" }]);
    });

    it("migrate --tenant looks the tenant up in the schema of the admin login", async () => {
      const other = withAdmin(["migrate", "cli_schema_other", "--tenant", tenantId]);
      expect(other.code, other.out).toBe(1);
      expect(other.out).toContain(`Tenant "${tenantId}" does not exist`);

      const done = withAdmin(["migrate", "cli_schema_other", "--tenant", tenantIdB]);
      expect(done.code, done.out).toBe(0);
      const fk = await suPool.query(
        "SELECT confrelid::regclass::text AS target FROM pg_constraint WHERE conname = 'fk_cli_schema_other_tenant_id'",
      );
      expect(fk.rows).toEqual([{ target: "tenancy_b.tenants" }]);
    });
  });
});

describe("Stratum tables in a schema whose name has a space", () => {
  const SCHEMA = "my strat";
  const named = (args: string[]) => withAdmin([...args, "--schema", SCHEMA]);

  beforeAll(async () => {
    await install(SCHEMA);
    await suPool.query(`GRANT REFERENCES (id) ON "${SCHEMA}".tenants TO "${APP}"`);
    await suPool.query(`CREATE TABLE public.cli_schema_spaced (id int)`);
    await suPool.query(`INSERT INTO public.cli_schema_spaced VALUES (1)`);
    await suPool.query(`ALTER TABLE public.cli_schema_spaced OWNER TO "${APP}"`);
  }, 120_000);

  it("doctor passes, with the subtree policies of that schema", () => {
    const { code, out } = named(["doctor"]);
    expect(code, out).toBe(0);
    expect(line(out, "Schema tables")).toContain("7/7");
    expect(line(out, "RLS policies")).toContain("filter by tenant");
    expect(line(out, "Stratum policies")).toContain("match");
    expect(line(out, "Control role")).toContain("Hardening active");
  });

  it("generate api-key writes the key into that schema", async () => {
    const { code, out } = named(["generate", "api-key", "--name", "cli_schema_spaced", "--tenant", tenantIdSpaced]);
    expect(code, out).toBe(0);
    const res = await suPool.query(`SELECT 1 FROM "${SCHEMA}".api_keys WHERE name = 'cli_schema_spaced'`);
    expect(res.rows).toHaveLength(1);
  });

  it("migrate --tenant finds the tenant in that schema and adds the foreign key", async () => {
    const { code, out } = named(["migrate", "cli_schema_spaced", "--tenant", tenantIdSpaced]);
    expect(code, out).toBe(0);
    const fk = await suPool.query(
      "SELECT confrelid::regclass::text AS target FROM pg_constraint WHERE conname = 'fk_cli_schema_spaced_tenant_id'",
    );
    expect(fk.rows).toEqual([{ target: `"${SCHEMA}".tenants` }]);
  });
});
