import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { bootstrapRolesSql, migrate, noopLogger, Stratum } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, controlRoleName, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * One table of database setups, and the verdict of each of the four checks of
 * a setup: initialize() with enforceRls, `stratum doctor`, `stratum health`
 * and the start of the control plane. Each setup is a copy of one healthy
 * database with one change.
 */

const CLI = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const SERVER = fileURLToPath(new URL("../../control-plane/dist/index.js", import.meta.url));

const PASSWORD = "sv_pw";
const ADMIN = `${ROLE_PREFIX}sv_admin`;
const APP = `${ROLE_PREFIX}sv_app`;
/** A role that a setup gives attributes or privileges to, and grants to the application login. */
const OTHER = `${ROLE_PREFIX}sv_other`;
const TEMPLATE = scratchDatabase("verdicts_base");
const DB = scratchDatabase("verdicts");
/** A healthy database with the Stratum tables in the schema `strat`. */
const STRAT_TEMPLATE = scratchDatabase("verdicts_strat");

const env = {
  NODE_ENV: "production",
  NO_COLOR: "1",
  STRATUM_ENCRYPTION_KEY: "k".repeat(48),
  STRATUM_HKDF_SALT: "ab".repeat(16),
  JWT_SECRET: "j".repeat(48),
  JWT_AUDIENCE: "stratum-control-plane",
};

const adminUrl = urlFor({ user: ADMIN, password: PASSWORD, database: DB });
const appUrl = urlFor({ user: APP, password: PASSWORD, database: DB });

let su: pg.Client;
let control: string;

async function inDatabase<T>(database: string, fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: urlFor({ database }) });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function resetRoles(): Promise<void> {
  for (const role of [APP, ADMIN]) {
    await su.query(`ALTER ROLE "${role}" NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOREPLICATION`);
  }
  // A membership is a property of the cluster, so no copy of a database resets it.
  const { rows } = await su.query<{ sql: string }>(
    `SELECT format('REVOKE %I FROM %I', r.rolname, m.rolname) AS sql FROM pg_auth_members a
       JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = $1`,
    [APP],
  );
  for (const row of rows) await su.query(row.sql);
  await dropTestRole(su, OTHER);
  await su.query(`CREATE ROLE "${OTHER}" NOLOGIN`);
  await su.query(`ALTER ROLE "${control}" NOSUPERUSER NOBYPASSRLS`);
}

/** Creates DB as a copy of a healthy database, then applies `change` to it as a superuser. */
async function setUp(change: string, template = TEMPLATE): Promise<void> {
  await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
  await resetRoles();
  await su.query(`CREATE DATABASE "${DB}" TEMPLATE "${template}"`);
  if (change !== "") await inDatabase(DB, (db) => db.query(change));
}

interface Verdict {
  ok: boolean;
  output: string;
}

async function initialize(url: string): Promise<Verdict> {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
  try {
    await new Stratum({ pool, adminPool, enforceRls: true, logger: noopLogger }).initialize();
    return { ok: true, output: "" };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  } finally {
    await pool.end();
    await adminPool.end();
  }
}

function cli(command: string, url: string): Verdict {
  const res = spawnSync(process.execPath, [CLI, command, "--database-url", url, "--admin-database-url", adminUrl], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 30_000,
  });
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}` };
}

/** Starts the server, and stops it when it listens or exits. */
function controlPlane(url: string): Promise<Verdict> {
  const child = spawn(process.execPath, ["--no-deprecation", SERVER], {
    env: { ...process.env, ...env, PORT: "0", DATABASE_URL: url, DATABASE_ADMIN_URL: adminUrl },
  });
  return new Promise((resolve) => {
    let output = "";
    let listening = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const read = (data: Buffer) => {
      output += data.toString();
      if (!listening && output.includes("Server listening at")) {
        listening = true;
        child.kill("SIGKILL");
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ ok: listening, output });
    });
  });
}

async function verdicts(url: string): Promise<Record<"initialize" | "doctor" | "health" | "controlPlane", Verdict>> {
  return {
    initialize: await initialize(url),
    doctor: cli("doctor", url),
    health: cli("health", url),
    controlPlane: await controlPlane(url),
  };
}

const accepted = (all: Awaited<ReturnType<typeof verdicts>>) =>
  Object.fromEntries(Object.entries(all).map(([check, verdict]) => [check, verdict.ok]));

const everyCheck = (ok: boolean) => ({ initialize: ok, doctor: ok, health: ok, controlPlane: ok });

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  control = await controlRoleName(su);
  for (const db of [DB, TEMPLATE, STRAT_TEMPLATE]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
  for (const role of [APP, ADMIN, OTHER]) await dropTestRole(su, role);
  for (const role of [APP, ADMIN]) await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}'`);
  await su.query(`CREATE DATABASE "${TEMPLATE}"`);
  await inDatabase(TEMPLATE, async (db) => {
    await db.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${ADMIN}"`);
    await db.query(bootstrapRolesSql({ adminRole: ADMIN, controlRole: control }));
  });
  const admin = new pg.Pool({ connectionString: urlFor({ user: ADMIN, password: PASSWORD, database: TEMPLATE }) });
  await migrate({ pool: admin, controlRole: control, applyControlRole: true });
  await admin.end();
  // The application's tables are in a schema with the name of its login.
  await inDatabase(TEMPLATE, async (db) => {
    await db.query(bootstrapRolesSql({ adminRole: ADMIN, appRole: APP, controlRole: control }));
    await db.query(`CREATE SCHEMA AUTHORIZATION "${APP}"`);
    await db.query(`SET ROLE "${APP}";
      CREATE TABLE "${APP}".orders (id int PRIMARY KEY, tenant_id uuid NOT NULL);
      CREATE INDEX ON "${APP}".orders (tenant_id);
      ALTER TABLE "${APP}".orders ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "${APP}".orders FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON "${APP}".orders
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
      RESET ROLE`);
  });

  await su.query(`CREATE DATABASE "${STRAT_TEMPLATE}"`);
  await inDatabase(STRAT_TEMPLATE, async (db) => {
    await db.query("CREATE SCHEMA strat");
    await db.query(`GRANT USAGE, CREATE ON SCHEMA strat TO "${ADMIN}"`);
    await db.query(bootstrapRolesSql({ adminRole: ADMIN, controlRole: control, schema: "strat" }));
  });
  const stratAdmin = new pg.Pool({
    connectionString: urlFor({ user: ADMIN, password: PASSWORD, database: STRAT_TEMPLATE }),
    options: "-c search_path=strat",
  });
  await migrate({ pool: stratAdmin, controlRole: control, applyControlRole: true });
  await stratAdmin.end();
  await inDatabase(STRAT_TEMPLATE, (db) =>
    db.query(bootstrapRolesSql({ adminRole: ADMIN, appRole: APP, controlRole: control, schema: "strat" })),
  );
}, 120_000);

afterAll(async () => {
  for (const db of [DB, TEMPLATE, STRAT_TEMPLATE]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
  await su.query(`ALTER ROLE "${control}" NOSUPERUSER NOBYPASSRLS`);
  for (const role of [APP, ADMIN, OTHER]) await dropTestRole(su, role);
  await su.end();
});

describe("a safe setup is accepted by all four checks", () => {
  it.each<[string, () => string]>([
    ["as `db roles --apply` leaves it", () => ""],
    ["with the REFERENCES grant on tenants (id)", () => `GRANT REFERENCES (id) ON public.tenants TO "${APP}"`],
    ["with an admin login that has BYPASSRLS and CREATEROLE", () => `ALTER ROLE "${ADMIN}" BYPASSRLS CREATEROLE`],
    [
      "with a membership in a superuser role that gives no rights (SET FALSE, INHERIT FALSE)",
      () => `ALTER ROLE "${OTHER}" SUPERUSER; GRANT "${OTHER}" TO "${APP}" WITH INHERIT FALSE, SET FALSE`,
    ],
    ["with a control role that is a superuser (a warning)", () => `ALTER ROLE "${control}" SUPERUSER`],
    [
      "with a policy of the control-plane name on a table of the application",
      () => `CREATE POLICY stratum_control_plane ON "${APP}".orders TO "${APP}"
               USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)`,
    ],
  ])("%s", async (_name, change) => {
    await setUp(change());

    const all = await verdicts(appUrl);

    expect(accepted(all), JSON.stringify(all, null, 1)).toEqual(everyCheck(true));
  }, 120_000);
});

/** Drops each control-role policy, as a restore into a server without the role does. */
const DROP_CONTROL_POLICIES = `DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT tablename FROM pg_policies WHERE policyname = 'stratum_control_plane' LOOP
    EXECUTE format('DROP POLICY stratum_control_plane ON public.%I', r.tablename);
  END LOOP;
END $$;`;

describe("an unsafe application login is refused by all four checks", () => {
  it.each<[string, () => string, RegExp]>([
    ["a superuser", () => `ALTER ROLE "${APP}" SUPERUSER`, /superuser/],
    ["a login with BYPASSRLS", () => `ALTER ROLE "${APP}" BYPASSRLS`, /BYPASSRLS/],
    [
      "a member of a superuser role",
      () => `ALTER ROLE "${OTHER}" SUPERUSER; GRANT "${OTHER}" TO "${APP}"`,
      /superuser or has BYPASSRLS/,
    ],
    [
      "a member of a BYPASSRLS role by SET ROLE only",
      () => `ALTER ROLE "${OTHER}" BYPASSRLS; GRANT "${OTHER}" TO "${APP}" WITH INHERIT FALSE, SET TRUE`,
      /superuser or has BYPASSRLS/,
    ],
    ["a member of the control role", () => `GRANT "${control}" TO "${APP}"`, /member of the control role/],
    ["the owner of a Stratum table", () => `ALTER TABLE public.api_keys OWNER TO "${APP}"`, /owns Stratum tables/],
    [
      "the owner of a Stratum function",
      () => `ALTER FUNCTION public.update_updated_at_column() OWNER TO "${APP}"`,
      /owns Stratum functions/,
    ],
    ["the owner of the Stratum schema", () => `ALTER SCHEMA public OWNER TO "${APP}"`, /owns the schema/],
    ["the owner of the database", () => `ALTER DATABASE "${DB}" OWNER TO "${APP}"`, /owns the schema/],
    ["a login with CREATE on the Stratum schema", () => `GRANT CREATE ON SCHEMA public TO "${APP}"`, /can create objects/],
    ["a writer of a Stratum table", () => `GRANT INSERT ON public.tenants TO "${APP}"`, /can write Stratum tables/],
    [
      "a writer of one column of a Stratum table",
      () => `GRANT UPDATE (value) ON public.config_entries TO "${APP}"`,
      /can write Stratum tables: config_entries/,
    ],
    ["a member of pg_write_all_data", () => `GRANT pg_write_all_data TO "${APP}"`, /can write Stratum tables/],
    ["a reader of api_keys", () => `GRANT SELECT ON public.api_keys TO "${APP}"`, /can read credential tables/],
    [
      "a reader of one column of api_keys",
      () => `GRANT SELECT (id) ON public.api_keys TO "${APP}"`,
      /can read credential tables: api_keys/,
    ],
    ["a login with TRIGGER on a Stratum table", () => `GRANT TRIGGER ON public.tenants TO "${APP}"`, /can create triggers/],
    [
      "the owner of a Stratum table while the control role is not applied",
      () => `${DROP_CONTROL_POLICIES} ALTER TABLE public.tenants OWNER TO "${APP}"`,
      /owns Stratum tables/,
    ],
    ["a login with REPLICATION", () => `ALTER ROLE "${APP}" REPLICATION`, /has REPLICATION/],
    [
      "a member of a REPLICATION role by SET ROLE only",
      () => `ALTER ROLE "${OTHER}" REPLICATION; GRANT "${OTHER}" TO "${APP}" WITH INHERIT FALSE, SET TRUE`,
      new RegExp(`REPLICATION: ${OTHER}`),
    ],
    ...["pg_read_server_files", "pg_write_server_files", "pg_execute_server_program"].map(
      (role): [string, () => string, RegExp] => [
        `a member of ${role}`,
        () => `GRANT ${role} TO "${APP}"`,
        new RegExp(role),
      ],
    ),
    [
      "a login that inherits pg_read_server_files without SET ROLE",
      () => `GRANT pg_read_server_files TO "${APP}" WITH INHERIT TRUE, SET FALSE`,
      /pg_read_server_files/,
    ],
  ])("%s", async (_name, change, reason) => {
    await setUp(change());

    const all = await verdicts(appUrl);

    expect(accepted(all), JSON.stringify(all, null, 1)).toEqual(everyCheck(false));
    for (const [check, verdict] of Object.entries(all)) expect(verdict.output, check).toMatch(reason);
  }, 120_000);

  it("the admin login", async () => {
    await setUp("");

    const all = await verdicts(adminUrl);

    expect(accepted(all), JSON.stringify(all, null, 1)).toEqual(everyCheck(false));
    for (const [check, verdict] of Object.entries(all)) expect(verdict.output, check).toMatch(/same (login|role)/);
  }, 120_000);
});

/** Makes each session of the application login run as OTHER. */
const runAsOther = () => `GRANT "${OTHER}" TO "${APP}"; ALTER ROLE "${APP}" IN DATABASE "${DB}" SET role = "${OTHER}";`;

describe("a connection that runs as another role than its login", () => {
  it.each<[string, () => string, () => string]>([
    ["a superuser login that sets a safe role", () => `ALTER ROLE "${APP}" SUPERUSER; ${runAsOther()}`, () => APP],
    ["a member of the control role that sets a safe role", () => `GRANT "${control}" TO "${APP}"; ${runAsOther()}`, () => APP],
    ["a safe login that sets an unsafe role", () => `ALTER ROLE "${OTHER}" BYPASSRLS; ${runAsOther()}`, () => OTHER],
  ])("doctor and health refuse %s and name it", async (_name, change, named) => {
    await setUp(change());

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, appUrl);
      expect(verdict.ok, verdict.output).toBe(false);
      expect(verdict.output, command).toMatch(new RegExp(`the app role "${named()}" (is|has|can use)`));
    }
  }, 120_000);

  it("doctor and health refuse a superuser login when the connection string sets the role", async () => {
    await setUp(`ALTER ROLE "${APP}" SUPERUSER`);
    const url = `${appUrl}?options=${encodeURIComponent(`-c role=${OTHER}`)}`;

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, url);
      expect(verdict.ok, verdict.output).toBe(false);
      expect(verdict.output, command).toContain(`the app role "${APP}" is a superuser`);
    }
  }, 120_000);

  it("doctor and health accept a safe login that sets a safe role", async () => {
    await setUp(runAsOther());

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, appUrl);
      expect(verdict.ok, verdict.output).toBe(true);
      expect(verdict.output, command).toMatch(/Not a member or owner; no writes or credential reads/);
    }
  }, 120_000);
});

/** One layout in which the search path of the application login does not find the Stratum tables. */
interface Layout {
  name: string;
  template: () => string;
  schema: string;
  settings: () => string;
}

const LAYOUTS: Layout[] = [
  {
    name: "the application's search path has only its own schema",
    template: () => TEMPLATE,
    schema: "public",
    settings: () => `ALTER ROLE "${APP}" IN DATABASE "${DB}" SET search_path = "${APP}";`,
  },
  {
    name: "the Stratum tables are in a schema off the application's search path",
    template: () => STRAT_TEMPLATE,
    schema: "strat",
    settings: () => `ALTER ROLE "${ADMIN}" IN DATABASE "${DB}" SET search_path = strat;`,
  },
];

describe.each(LAYOUTS)("when $name", ({ template, schema, settings }) => {
  it("all four checks accept the healthy database", async () => {
    await setUp(settings(), template());

    const all = await verdicts(appUrl);

    expect(accepted(all), JSON.stringify(all, null, 1)).toEqual(everyCheck(true));
  }, 120_000);

  it.each<[string, () => string, RegExp]>([
    ["a writer of a Stratum table", () => `GRANT INSERT ON ${schema}.tenants TO "${APP}"`, /can write Stratum tables/],
    ["a reader of api_keys", () => `GRANT SELECT ON ${schema}.api_keys TO "${APP}"`, /can read credential tables/],
    ["the owner of a Stratum table", () => `ALTER TABLE ${schema}.roles OWNER TO "${APP}"`, /owns Stratum tables/],
    ["a login with CREATE on the Stratum schema", () => `GRANT CREATE ON SCHEMA ${schema} TO "${APP}"`, /can create objects/],
  ])("all four checks refuse %s", async (_name, change, reason) => {
    await setUp(`${settings()} ${change()}`, template());

    const all = await verdicts(appUrl);

    expect(accepted(all), JSON.stringify(all, null, 1)).toEqual(everyCheck(false));
    for (const [check, verdict] of Object.entries(all)) expect(verdict.output, check).toMatch(reason);
  }, 120_000);
});

/** A view over a Stratum table that the application login can read. */
const view = (name: string, from = "public.tenants") =>
  `CREATE VIEW public.${name} AS SELECT id FROM ${from}; GRANT SELECT ON public.${name} TO "${APP}";`;

const definer = (name: string) =>
  `CREATE FUNCTION public.${name}() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS 'SELECT 1';`;

describe("an object that runs with the rights of its owner is a warning of doctor and health", () => {
  it.each<[string, () => string, RegExp]>([
    ["a view of a superuser", () => view("all_tenants"), /view public\.all_tenants/],
    [
      "a view on such a view",
      () => `CREATE VIEW public.inner_tenants WITH (security_invoker) AS SELECT id FROM public.tenants;
             ${view("outer_tenants", "public.inner_tenants")}`,
      /view public\.outer_tenants/,
    ],
    [
      "a materialized view of a role with BYPASSRLS",
      () => `ALTER ROLE "${OTHER}" BYPASSRLS; GRANT SELECT ON public.tenants TO "${OTHER}";
             CREATE MATERIALIZED VIEW public.tenant_copy AS SELECT id FROM public.tenants;
             ALTER MATERIALIZED VIEW public.tenant_copy OWNER TO "${OTHER}";
             GRANT SELECT ON public.tenant_copy TO "${APP}"`,
      /materialized view public\.tenant_copy/,
    ],
    [
      "a view of a member of the control role",
      () => `${view("member_view")} GRANT "${control}" TO "${OTHER}"; ALTER VIEW public.member_view OWNER TO "${OTHER}"`,
      /view public\.member_view/,
    ],
    ["a SECURITY DEFINER function of a superuser", () => definer("lookup"), /review function public\.lookup\(\)/],
  ])("%s", async (_name, change, object) => {
    await setUp(change());

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, appUrl);
      expect(verdict.ok, verdict.output).toBe(true);
      expect(verdict.output, command).toMatch(/Owner rights/);
      expect(verdict.output, command).toMatch(object);
    }
  }, 120_000);

  it("leaves out each object that does not meet all the conditions", async () => {
    await setUp(`
      CREATE VIEW public.invoker_view WITH (security_invoker = true) AS SELECT id FROM public.tenants;
      GRANT SELECT ON public.invoker_view TO "${APP}";
      CREATE VIEW public.private_view AS SELECT id FROM public.tenants;
      CREATE VIEW public.plain_view AS SELECT 1 AS one; GRANT SELECT ON public.plain_view TO "${APP}";
      ${view("ordinary_view")}
      GRANT SELECT ON public.tenants TO "${OTHER}"; ALTER VIEW public.ordinary_view OWNER TO "${OTHER}";
      ${definer("closed")} REVOKE EXECUTE ON FUNCTION public.closed() FROM PUBLIC;
      ${definer("ordinary_owner")} ALTER FUNCTION public.ordinary_owner() OWNER TO "${OTHER}";
      CREATE EXTENSION pgcrypto;
      ${definer("in_extension")} ALTER EXTENSION pgcrypto ADD FUNCTION public.in_extension();
      CREATE FUNCTION public.app_area(int) RETURNS int LANGUAGE sql AS 'SELECT $1';
      CREATE SCHEMA hidden; CREATE FUNCTION hidden.off_path() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
    `);

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, appUrl);
      expect(verdict.ok, verdict.output).toBe(true);
      expect(verdict.output, command).not.toMatch(/Owner rights/);
    }
  }, 120_000);

  it("is not printed for the healthy database", async () => {
    await setUp("");

    for (const command of ["doctor", "health"]) {
      expect(cli(command, appUrl).output, command).not.toMatch(/Owner rights/);
    }
  }, 120_000);
});

// initialize() and the control plane check the logins. doctor and health also
// compare the tables, the policies and the objects on them.
describe("a fault of the database is a failure of doctor and health", () => {
  it.each<[string, () => string, RegExp]>([
    ["a Stratum table without forced RLS", () => "ALTER TABLE public.tenants NO FORCE ROW LEVEL SECURITY", /not enabled and forced/],
    [
      "a changed Stratum policy",
      () => "DROP POLICY tenant_isolation ON public.config_entries; CREATE POLICY tenant_isolation ON public.config_entries USING (true)",
      /tenant_isolation differs/,
    ],
    ["the control role not applied", () => DROP_CONTROL_POLICIES, /stratum_control_plane is missing/],
    [
      "a rule on a Stratum table",
      () => "CREATE RULE extra AS ON DELETE TO public.webhooks DO ALSO NOTHING",
      /rule extra on webhooks/,
    ],
    [
      "a table of the application without RLS, on the search path",
      () => `CREATE TABLE "${APP}".notes (tenant_id uuid)`,
      /notes: RLS not enabled/,
    ],
    [
      "a table without RLS in another schema of the search path",
      () => `CREATE SCHEMA shop; CREATE TABLE shop.carts (tenant_id uuid);
             GRANT USAGE ON SCHEMA shop TO "${APP}";
             ALTER ROLE "${APP}" IN DATABASE "${DB}" SET search_path = shop, "$user", public`,
      /shop\.carts: RLS not enabled/,
    ],
  ])("%s", async (_name, change, reason) => {
    await setUp(change());

    for (const command of ["doctor", "health"]) {
      const verdict = cli(command, appUrl);
      expect(verdict.ok, verdict.output).toBe(false);
      expect(verdict.output, command).toMatch(reason);
      expect(verdict.output, command).toMatch(/Checked [Ss]chemas.*public/);
    }
  }, 120_000);

  it("names each checked schema and its tables in scan", async () => {
    await setUp(`CREATE TABLE "${APP}".notes (tenant_id uuid)`);

    const { output } = cli("scan", appUrl);

    expect(output).toContain(`Checked schemas: ${APP}, public`);
    expect(output).toContain(`${APP}.notes`);
  });
});

describe("health without the admin login", () => {
  it("accepts the healthy database with the rights of the application login only", async () => {
    await setUp("");

    const res = spawnSync(process.execPath, [CLI, "health", "--database-url", appUrl], {
      encoding: "utf8",
      env: { ...process.env, ...env, DATABASE_ADMIN_URL: "" },
      timeout: 30_000,
    });

    expect(res.status, res.stdout).toBe(0);
    expect(res.stdout).toContain("No admin login");
    expect(res.stdout).not.toContain("Could not");
  });
});

describe("API keys with a legacy hash", () => {
  it("are counted by doctor as a warning, without an ID or a name", async () => {
    await setUp("");
    const hash = crypto.randomBytes(32).toString("hex");
    const id = await inDatabase(DB, async (db) => {
      const insert = (keyHash: string, extra: string) =>
        db.query<{ id: string }>(
          `INSERT INTO public.api_keys (key_hash, key_prefix, name, hash_version${extra ? ", " + extra.split("=")[0] : ""})
           VALUES ($1, 'sk_test_zzz', 'legacy-name', 1${extra ? ", " + extra.split("=")[1] : ""}) RETURNING id`,
          [keyHash],
        );
      await insert(crypto.randomBytes(32).toString("hex"), "revoked_at=now()");
      await insert(crypto.randomBytes(32).toString("hex"), "expires_at=now() - interval '1 day'");
      return (await insert(hash, "")).rows[0].id;
    });

    const { ok, output } = cli("doctor", appUrl);

    expect(ok, output).toBe(true);
    expect(output).toContain("1 active key(s) with a legacy hash");
    expect(output).toContain("allowLegacyKeyHashes");
    expect(output).toContain("/guides/hardening-roles/#api-key-hashes");
    const section = output.slice(output.indexOf("Legacy API key hashes"), output.indexOf("Expired API keys"));
    for (const secret of [id.slice(0, 8), "legacy-name", "sk_test_zzz", hash]) expect(section).not.toContain(secret);
  });
});

describe("a 1.x database", () => {
  it.each(["health", "scan"])("%s names the upgrade guide and lists no table to migrate", async (command) => {
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    await su.query(`CREATE DATABASE "${DB}"`);
    await inDatabase(DB, (db) =>
      db.query(`CREATE TABLE tenants (id uuid PRIMARY KEY, ancestry_ltree text);
                CREATE TABLE stratum_security (id boolean PRIMARY KEY)`),
    );

    const { ok, output } = cli(command, urlFor({ database: DB }));

    expect(ok, output).toBe(false);
    expect(output).toContain("/guides/v2-migration/");
    expect(output).not.toMatch(/stratum migrate|stratum_security/);
  });
});
