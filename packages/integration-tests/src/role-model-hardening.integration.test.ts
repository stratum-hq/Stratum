import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { inspectRoleModel, migrate, Stratum, type StratumLogger } from "@stratum-hq/lib";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";

/**
 * The role-model checks on an install whose owner is a login with CREATEROLE
 * but no superuser, as on many managed services:
 *
 * - the control-role opt-in counts only when the migrating session sets it;
 * - `stratum db roles --apply` runs only as a superuser or the named admin
 *   login;
 * - with adminPool and enforceRls, an application login that can create
 *   objects in the Stratum schema stops initialize(), also when the control
 *   role is not applied; without adminPool it is a warning;
 * - applying the control role takes every Stratum function from its former
 *   owner;
 * - autoMigrate refuses an adminPool that logs in as the application login;
 * - an admin login with BYPASSRLS still needs the control role, a superuser
 *   does not.
 */

const DB = scratchDatabase("role_checks");
/** A new database for the opt-in test. */
const NEW_DB = scratchDatabase("role_checks_new");
const OWNER = `${ROLE_PREFIX}rc_owner`;
const APP = `${ROLE_PREFIX}rc_app`;
const CONTROL = `${ROLE_PREFIX}rc_control`;
/** The control role that the database of the opt-in test would get. */
const NEW_CONTROL = `${ROLE_PREFIX}rc_new_control`;
/** A login that is not the owner and not a member of a control role. */
const OTHER = `${ROLE_PREFIX}rc_other`;
const PASSWORD = "rc_pw";
// Overrides a stratum.control_role that PGOPTIONS may set for the whole run.
const CONTROL_OPTION = `-c stratum.control_role=${CONTROL}`;
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../cli/dist/index.js");
const SUPERUSER = decodeURIComponent(new URL(BASE_URL).username);

const ownerUrl = urlFor({ user: OWNER, password: PASSWORD, database: DB });
const appUrl = urlFor({ user: APP, password: PASSWORD, database: DB });

let su: pg.Client;
let suDb: pg.Pool;

function capture(): StratumLogger & { warnings: string[] } {
  const warnings: string[] = [];
  return { warnings, info() {}, error() {}, warn: (msg: string) => warnings.push(msg) };
}

function poolFor(url: string): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 2, options: CONTROL_OPTION });
}

async function withPools<T>(urls: string[], fn: (...pools: pg.Pool[]) => Promise<T>): Promise<T> {
  const pools = urls.map(poolFor);
  try {
    return await fn(...pools);
  } finally {
    await Promise.all(pools.map((p) => p.end()));
  }
}

async function isMember(role: string, control = CONTROL): Promise<boolean> {
  const res = await suDb.query(
    "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $2) AND pg_has_role($1, $2, 'MEMBER') AS m",
    [role, control],
  );
  return res.rows[0].m === true;
}

async function controlPolicies(): Promise<number> {
  const res = await suDb.query("SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'stratum_control_plane'");
  return res.rows[0].n;
}

beforeAll(async () => {
  su = new pg.Client({ connectionString: BASE_URL });
  await su.connect();
  for (const db of [DB, NEW_DB]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
  const roles = [OWNER, APP, OTHER, CONTROL, NEW_CONTROL];
  for (const role of roles) await dropTestRole(su, role);
  await su.query(`CREATE ROLE "${OWNER}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE`);
  for (const role of [APP, OTHER]) {
    await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  }
  for (const db of [DB, NEW_DB]) await su.query(`CREATE DATABASE "${db}" OWNER "${OWNER}"`);
  suDb = new pg.Pool({ connectionString: urlFor({ database: DB }), max: 2, options: CONTROL_OPTION });
  await withPools([ownerUrl], (owner) => migrate({ pool: owner, controlRole: CONTROL, applyControlRole: true }));
}, 120_000);

afterAll(async () => {
  await suDb?.end();
  for (const db of [DB, NEW_DB]) await su.query(`DROP DATABASE IF EXISTS "${db}"`);
  for (const role of [OWNER, APP, OTHER, CONTROL, NEW_CONTROL]) await dropTestRole(su, role);
  await su.end();
});

describe("initialize() while the control role is not applied", () => {
  // A database can lose the policies of the control role, for example in a
  // restore into a server that does not have the role.
  beforeAll(async () => {
    await suDb.query(`DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT tablename FROM pg_policies WHERE policyname = 'stratum_control_plane' LOOP
        EXECUTE format('DROP POLICY stratum_control_plane ON public.%I', r.tablename);
      END LOOP;
    END $$`);
  });

  afterAll(async () => {
    await suDb.query("SELECT public.stratum_apply_control_role($1, 'public')", [CONTROL]);
  });

  it("fails with adminPool and enforceRls when the application login can create objects in the Stratum schema", async () => {
    expect(await controlPolicies()).toBe(0);
    await suDb.query(`GRANT CREATE ON SCHEMA public TO "${APP}"`);
    try {
      await withPools([appUrl, ownerUrl], async (app, owner) => {
        const stratum = new Stratum({ pool: app, adminPool: owner, controlRole: CONTROL, enforceRls: true, logger: capture() });
        await expect(stratum.initialize()).rejects.toThrow(/can create objects in the schema "public"/);
      });
    } finally {
      await suDb.query(`REVOKE CREATE ON SCHEMA public FROM "${APP}"`);
    }
  });
});

describe("an admin login that is not a member of the control role", () => {
  it("is reported with the grant to run when it has BYPASSRLS", async () => {
    await su.query(`ALTER ROLE "${OTHER}" BYPASSRLS`);
    try {
      const before = await inspectRoleModel({ pool: suDb, adminRole: OTHER, controlRole: CONTROL });
      expect(before.adminIssues).toHaveLength(1);
      const grant = /GRANT .*;/.exec(before.adminIssues![0])?.[0];
      expect(grant).toContain(`GRANT "${CONTROL}" TO "${OTHER}"`);

      await suDb.query(grant!);
      const after = await inspectRoleModel({ pool: suDb, adminRole: OTHER, controlRole: CONTROL });
      expect(after.adminIssues).toEqual([]);
    } finally {
      await suDb.query(`REVOKE "${CONTROL}" FROM "${OTHER}"`);
      await su.query(`ALTER ROLE "${OTHER}" NOBYPASSRLS`);
    }
  });

  it("is accepted when it is a superuser", async () => {
    const report = await inspectRoleModel({ pool: suDb, adminRole: SUPERUSER, controlRole: CONTROL });
    expect(report.adminIssues).toEqual([]);
  });
});

describe("the control-role opt-in of a new database", () => {
  it("does not count when it comes from a role default rather than the migrating session", async () => {
    await su.query(`ALTER ROLE "${OWNER}" IN DATABASE "${NEW_DB}" SET stratum.apply_control_role = 'on'`);
    try {
      const url = urlFor({ user: OWNER, password: PASSWORD, database: NEW_DB });
      await withPools([url], async (owner) => {
        await expect(migrate({ pool: owner, controlRole: NEW_CONTROL })).rejects.toThrow(/created no table/);
        expect((await owner.query("SELECT to_regclass('public.tenants') IS NULL AS absent")).rows[0].absent).toBe(true);
      });
    } finally {
      await su.query(`ALTER ROLE "${OWNER}" IN DATABASE "${NEW_DB}" RESET stratum.apply_control_role`);
    }
    const role = await su.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [NEW_CONTROL]);
    expect(role.rows).toEqual([]);
  });
});

describe("stratum db roles --apply", () => {
  it("refuses to run as a login that is neither a superuser nor the named admin login", async () => {
    const res = spawnSync(process.execPath, [CLI, "db", "roles", "--apply", "--database-url", urlFor({ user: OTHER, password: PASSWORD, database: DB }), "--control-role", CONTROL], {
      encoding: "utf8",
      env: { ...process.env, PGOPTIONS: "", NODE_ENV: "test", DATABASE_ADMIN_URL: "" },
      timeout: 60000,
    });
    expect(res.status).toBe(1);
    expect(`${res.stdout}${res.stderr}`).toMatch(/not a superuser/);
    expect(await isMember(OTHER)).toBe(false);
  });
});

describe("stratum_apply_control_role()", () => {
  const FUNCTIONS = [
    "update_updated_at_column", "refuse_tenant_parent_cycle", "refuse_tenant_tree_column_change",
    "stratum_subtree_tenant_ids", "stratum_apply_control_role",
  ];

  it("leaves the former owner of the Stratum objects owning none of the Stratum functions", async () => {
    await suDb.query(`DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT p.oid::regprocedure AS fn FROM pg_proc p
                WHERE p.pronamespace = 'public'::regnamespace
                  AND p.proname = ANY (ARRAY[${FUNCTIONS.map((f) => `'${f}'`).join(", ")}]) LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.fn, '${OTHER}');
      END LOOP;
    END $$`);
    await suDb.query("SELECT public.stratum_apply_control_role($1, 'public')", [CONTROL]);
    const res = await suDb.query<{ proname: string; owner: string }>(
      `SELECT p.proname::text, pg_get_userbyid(p.proowner)::text AS owner FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname = ANY ($1::text[])
        ORDER BY 1`,
      [FUNCTIONS],
    );
    expect(res.rows).toHaveLength(FUNCTIONS.length);
    for (const row of res.rows) expect([CONTROL, SUPERUSER], row.proname).toContain(row.owner);
    expect(res.rows.find((r) => r.proname === "refuse_tenant_tree_column_change")?.owner).toBe(CONTROL);
  });
});

describe("initialize() and CREATE on the Stratum schema", () => {
  it("warns when the application login can create objects in the Stratum schema", async () => {
    await suDb.query(`GRANT CREATE ON SCHEMA public TO "${APP}"`);
    try {
      const logger = capture();
      await withPools([appUrl, ownerUrl], (app, adminPool) =>
        new Stratum({ pool: app, adminPool, controlRole: CONTROL, logger }).initialize(),
      );
      expect(logger.warnings.join("\n")).toMatch(/the app role "[^"]+" can create objects in the schema "public"/);
    } finally {
      await suDb.query(`REVOKE CREATE ON SCHEMA public FROM "${APP}"`);
    }
  });
});

describe("autoMigrate with adminPool", () => {
  it("refuses an adminPool that logs in as the same role as pool", async () => {
    await withPools([ownerUrl, ownerUrl], async (pool, adminPool) => {
      const stratum = new Stratum({ pool, adminPool, controlRole: CONTROL, autoMigrate: true, logger: capture() });
      await expect(stratum.initialize()).rejects.toThrow(/adminPool and pool log in as the same role/);
    });
  });
});
