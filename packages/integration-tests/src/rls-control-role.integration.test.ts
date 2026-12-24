import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { APP_READ_TABLES, migrate, noopLogger, Stratum } from "@stratum-hq/lib";
import { lockLegacySwitch, publishedCli1x, publishedLib1x } from "./helpers/published-1x.js";
import {
  BASE_URL,
  ROLE_PREFIX,
  controlRoleName,
  dropTestRole,
  errorCode,
  inRolledBackTx,
  scratchDatabase,
  urlFor,
} from "./helpers/role-model.js";

/**
 * The control-role model, checked from the application role's side: what SQL
 * that runs as the application role can and cannot reach once the model is
 * applied.
 *
 * The application roles here are LOGIN roles that connect directly, not
 * roles a superuser switches to, so nothing in the session can leave them.
 * The database is set up the way the hardened deployment is:
 *
 * - The migrations run as another role, so the application role owns
 *   nothing. Three setups run the same checks:
 *   1. a superuser creates a new database;
 *   2. an upgrade: a database owner without CREATEROLE migrates with 1.11,
 *      which skips the control role with a warning, a superuser then runs the
 *      bootstrap SQL of 1.11, and the owner migrates to 2.0;
 *   3. a 1.x install that the application role itself migrated and owns
 *      (with the old schema grants), hardened with the 0.12 CLI: a superuser
 *      runs `stratum db roles --apply` with a separate admin login, the admin
 *      login runs `stratum db lock`, and then migrates to 2.0. Before that,
 *      the application role, still the owner, changes the tables the way an
 *      owner can: a tenant_isolation policy that admits every row, an extra
 *      permissive policy, and row-level security turned off on api_keys.
 *      The bootstrap must restore every Stratum policy and the RLS flags.
 * - APP_ROLE has the recommended grants: SELECT on the read-list tables only.
 * - WIDE_ROLE has the write grants older setups gave the application role
 *   (docker/init-db.sql: ALL on every table), to show that row-level security
 *   holds without the privilege lockdown too.
 *
 * Tree: A -> A1, and B. Each tenant has rows in each read-list table, and an
 * api key.
 */

const MODES = [
  { key: "su", title: "created by a superuser" },
  { key: "upgrade", title: "upgraded from 1.11 by a role without CREATEROLE, after the bootstrap SQL" },
  { key: "cli", title: "owned by the application role on 1.11, hardened with the 0.12 CLI, then upgraded" },
] as const;

/** Runs the published 0.12 CLI and throws when it exits non-zero. */
async function runCli1x(args: string[]): Promise<void> {
  const res = spawnSync(process.execPath, [await publishedCli1x(), ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "test", DATABASE_ADMIN_URL: "" },
    timeout: 60000,
  });
  if (res.status !== 0) {
    throw new Error(`stratum ${args.slice(0, 2).join(" ")} exited ${res.status}:\n${res.stdout}${res.stderr}`);
  }
}

for (const mode of MODES) {
describe(mode.title, () => {
  const DB = scratchDatabase(`ctl_attack_${mode.key}`);
  const APP_ROLE = `${ROLE_PREFIX}attack_${mode.key}_app`;
  const WIDE_ROLE = `${ROLE_PREFIX}attack_${mode.key}_wide`;
  const OWNER_ROLE = `${ROLE_PREFIX}attack_${mode.key}_owner`;
  const PASSWORD = "attack_pw";

  let su: pg.Client;
  let suPool: pg.Pool;
  let ownerPool: pg.Pool | undefined;
  let appPool: pg.Pool;
  let widePool: pg.Pool;
  let control: string;
  const ids = { a: "", a1: "", b: "" };

  /** Runs `fn` as `pool`'s role with the bypass setting on and tenant `tenant` in context. */
  function withBypassAndTenant<T>(
    pool: pg.Pool,
    tenant: string | null,
    fn: (c: pg.PoolClient) => Promise<T>,
    scope = "",
  ): Promise<T> {
    return inRolledBackTx(pool, async (c) => {
      await c.query("SET LOCAL app.bypass_rls = 'on'");
      await c.query(
        "SELECT set_config('app.current_tenant_id', $1, true), set_config('app.tenant_scope', $2, true)",
        [tenant ?? "", scope],
      );
      return fn(c);
    });
  }

  async function countAsSuperuser(table: string, tenant: string): Promise<number> {
    const res = await suPool.query(
      table === "tenants"
        ? `SELECT count(*)::int AS n FROM tenants WHERE id = $1`
        : table === "webhook_deliveries"
          ? `SELECT count(*)::int AS n FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.event_id WHERE e.tenant_id = $1`
          : table === "principal_roles"
            ? `SELECT count(*)::int AS n FROM principal_roles p JOIN roles r ON r.id = p.role_id WHERE r.tenant_id = $1`
            : `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
      [tenant],
    );
    return res.rows[0].n;
  }

  beforeAll(async () => {
    su = new pg.Client({ connectionString: BASE_URL });
    await su.connect();
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const role of [APP_ROLE, WIDE_ROLE, OWNER_ROLE]) {
      await dropTestRole(su, role);
      await su.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    }
    await su.query(`CREATE DATABASE "${DB}"${mode.key === "upgrade" ? ` OWNER "${OWNER_ROLE}"` : ""}`);

    suPool = new pg.Pool({ connectionString: urlFor({ database: DB }), max: 3 });
    control = await controlRoleName(suPool);
    let admin: pg.Pool = suPool;
    if (mode.key === "upgrade") {
      const lib1x = await publishedLib1x();
      ownerPool = new pg.Pool({ connectionString: urlFor({ user: OWNER_ROLE, password: PASSWORD, database: DB }), max: 2 });
      await lib1x.migrate({ pool: ownerPool });
      const applied = await suPool.query("SELECT 1 FROM pg_policies WHERE policyname = 'stratum_control_plane'");
      expect(applied.rows).toEqual([]);
      await suPool.query(lib1x.bootstrapRolesSql({ adminRole: OWNER_ROLE, controlRole: control }));
      await lockLegacySwitch(ownerPool);
      await migrate({ pool: ownerPool });
      admin = ownerPool;
    } else if (mode.key === "cli") {
      // The grants older setups gave the application login (docker/init-db.sql before 1.8).
      await suPool.query(`GRANT ALL ON SCHEMA public TO "${APP_ROLE}"`);
      await suPool.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);
      await suPool.query(`CREATE EXTENSION IF NOT EXISTS ltree`);
      const appOwner = new pg.Pool({ connectionString: urlFor({ user: APP_ROLE, password: PASSWORD, database: DB }), max: 2 });
      try {
        await (await publishedLib1x()).migrate({ pool: appOwner });
        await appOwner.query("ALTER POLICY tenant_isolation ON tenants USING (true) WITH CHECK (true)");
        await appOwner.query("CREATE POLICY app_extra ON config_entries FOR SELECT USING (true)");
        await appOwner.query("ALTER TABLE api_keys DISABLE ROW LEVEL SECURITY");
      } finally {
        await appOwner.end();
      }
      await runCli1x([
        "db", "roles", "--apply", "--database-url", urlFor({ database: DB }),
        "--admin-role", OWNER_ROLE, "--app-role", APP_ROLE,
      ]);
      await runCli1x(["db", "lock", "--admin-database-url", urlFor({ user: OWNER_ROLE, password: PASSWORD, database: DB })]);
      ownerPool = new pg.Pool({ connectionString: urlFor({ user: OWNER_ROLE, password: PASSWORD, database: DB }), max: 2 });
      await migrate({ pool: ownerPool });
      admin = ownerPool;
    } else {
      await migrate({ pool: suPool });
    }
    const stratum = new Stratum({ adminPool: admin, pool: admin, logger: noopLogger });
    const audit = { actor_id: "attack-setup", actor_type: "system" as const };
    ids.a = (await stratum.createTenant({ name: "A", slug: "atk_a" }, audit)).id;
    ids.a1 = (await stratum.createTenant({ name: "A1", slug: "atk_a1", parent_id: ids.a }, audit)).id;
    ids.b = (await stratum.createTenant({ name: "B", slug: "atk_b" }, audit)).id;
    for (const [label, id] of Object.entries(ids)) {
      await stratum.setConfig(id, `cfg_${label}`, { value: label });
      await stratum.createPermission(id, { key: `perm_${label}`, value: true });
      const role = await stratum.createRole({ name: `role_${label}`, scopes: ["read"], tenant_id: id });
      await stratum.assignRole("user", `user_${label}`, role.id, id);
      await stratum.recordUsage(id, { metric: "calls", quantity: 1 });
      await stratum.grantConsent(id, { subject_id: `subj_${label}`, purpose: "analytics" });
      await stratum.createApiKey(id, `key_${label}`);
      // A webhook event and its delivery, which only the dispatcher writes.
      await suPool.query(
        `WITH w AS (
           INSERT INTO webhooks (tenant_id, url, secret_hash) VALUES ($1, 'https://hooks.example.test/atk', 'x') RETURNING id
         ), e AS (
           INSERT INTO webhook_events (type, tenant_id) VALUES ('tenant.updated', $1) RETURNING id
         )
         INSERT INTO webhook_deliveries (webhook_id, event_id) SELECT w.id, e.id FROM w, e`,
        [id],
      );
      await stratum.createAbacPolicy(id, {
        name: `abac_${label}`,
        resource_type: "doc",
        action: "read",
        effect: "allow",
        conditions: [],
      });
    }
    await stratum.createRegion({ display_name: "Attack region", slug: "atk_region" });

    await suPool.query(`GRANT USAGE ON SCHEMA public TO "${APP_ROLE}", "${WIDE_ROLE}"`);
    await suPool.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${WIDE_ROLE}"`);
    // `db roles --apply` gave the application role of the CLI setup its grants.
    if (mode.key !== "cli") await suPool.query(`GRANT SELECT ON ${APP_READ_TABLES.join(", ")} TO "${APP_ROLE}"`);

    appPool = new pg.Pool({ connectionString: urlFor({ user: APP_ROLE, password: PASSWORD, database: DB }), max: 2 });
    widePool = new pg.Pool({ connectionString: urlFor({ user: WIDE_ROLE, password: PASSWORD, database: DB }), max: 2 });
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await widePool?.end();
    await ownerPool?.end();
    await suPool?.end();
    await su.query(`DROP DATABASE IF EXISTS "${DB}"`);
    for (const role of [APP_ROLE, WIDE_ROLE, OWNER_ROLE]) await dropTestRole(su, role);
    await su.end();
  });

  describe("the application role with the recommended grants", () => {
    it("logs in as itself, not as a superuser or a member of the control role", async () => {
      const res = await appPool.query(
        `SELECT current_user AS me, r.rolsuper, r.rolbypassrls,
                EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1 AND pg_has_role(current_user, oid, 'MEMBER')) AS member
           FROM pg_roles r WHERE r.rolname = current_user`,
        [control],
      );
      expect(res.rows[0]).toEqual({ me: APP_ROLE, rolsuper: false, rolbypassrls: false, member: false });
    });

    it("reads only tenant A's rows on every read-list table with app.bypass_rls on and tenant A in context", async () => {
      for (const table of APP_READ_TABLES) {
        const total = await suPool.query(`SELECT count(*)::int AS n FROM ${table}`);
        const own = await countAsSuperuser(table, ids.a);
        const seen = await withBypassAndTenant(appPool, ids.a, (c) =>
          c.query(`SELECT count(*)::int AS n FROM ${table}`),
        );
        expect({ table, n: seen.rows[0].n }).toEqual({ table, n: own });
        // The table has rows of A and of B, so this check can fail.
        expect({ table, own: own > 0, others: total.rows[0].n > own }).toEqual({ table, own: true, others: true });
      }
      const tenants = await withBypassAndTenant(appPool, ids.a, (c) => c.query("SELECT id FROM tenants"));
      expect(tenants.rows.map((r) => r.id)).toEqual([ids.a]);
    });

    it("reads 0 rows on every read-list table with app.bypass_rls on and no tenant context", async () => {
      for (const table of APP_READ_TABLES) {
        const seen = await withBypassAndTenant(appPool, null, (c) =>
          c.query(`SELECT count(*)::int AS n FROM ${table}`),
        );
        expect({ table, n: seen.rows[0].n }).toEqual({ table, n: 0 });
      }
    });

    it("is denied SELECT on api_keys, tenant_domains, webhooks and regions", async () => {
      for (const table of ["api_keys", "tenant_domains", "webhooks", "regions"]) {
        const code = await errorCode(() =>
          withBypassAndTenant(appPool, ids.a, (c) => c.query(`SELECT * FROM ${table}`)),
        );
        expect({ table, code }).toEqual({ table, code: "42501" });
      }
    });

    it("is denied INSERT into api_keys and tenants", async () => {
      expect(
        await errorCode(() =>
          withBypassAndTenant(appPool, ids.a, (c) =>
            c.query(
              `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, name) VALUES (NULL, repeat('a', 64), 'sk_', 'x')`,
            ),
          ),
        ),
      ).toBe("42501");
      expect(
        await errorCode(() =>
          withBypassAndTenant(appPool, ids.a, (c) =>
            c.query(`INSERT INTO tenants (name, slug, ancestry_path) VALUES ('x', 'atk_x', '/')`),
          ),
        ),
      ).toBe("42501");
    });

    it("is denied moving tenant A under tenant B", async () => {
      const code = await errorCode(() =>
        withBypassAndTenant(appPool, ids.a, (c) =>
          c.query("UPDATE tenants SET parent_id = $1 WHERE id = $2", [ids.b, ids.a]),
        ),
      );
      expect(code).toBe("42501");
    });

    it("is denied SET ROLE to the control role", async () => {
      const code = await errorCode(() => inRolledBackTx(appPool, (c) => c.query(`SET ROLE "${control}"`)));
      expect(code).toBe("42501");
    });

    it("is denied turning row-level security off or replacing a Stratum helper", async () => {
      const attempts = [
        "ALTER TABLE tenants DISABLE ROW LEVEL SECURITY",
        "ALTER TABLE api_keys NO FORCE ROW LEVEL SECURITY",
        "DROP POLICY tenant_isolation ON tenants",
        `CREATE OR REPLACE FUNCTION stratum_subtree_tenant_ids() RETURNS uuid[] LANGUAGE sql AS $$ SELECT array_agg(id) FROM tenants $$`,
      ];
      for (const sql of attempts) {
        const code = await errorCode(() => inRolledBackTx(appPool, (c) => c.query(sql)));
        expect({ sql, code }).toEqual({ sql, code: "42501" });
      }
    });

    it("reads tenant A's subtree, and only that subtree, in subtree scope even with app.bypass_rls on", async () => {
      const res = await withBypassAndTenant(
        appPool,
        ids.a,
        (c) => c.query("SELECT id FROM tenants"),
        "subtree",
      );
      expect(res.rows.map((r) => r.id).sort()).toEqual([ids.a, ids.a1].sort());
      const cfg = await withBypassAndTenant(
        appPool,
        ids.a,
        (c) => c.query("SELECT key FROM config_entries ORDER BY key"),
        "subtree",
      );
      expect(cfg.rows.map((r) => r.key)).toEqual(["cfg_a", "cfg_a1"]);
    });

    it("gets the subtree from stratum_subtree_tenant_ids() in subtree scope without recursing", async () => {
      const res = await withBypassAndTenant(
        appPool,
        ids.a,
        (c) => c.query<{ ids: string[] }>("SELECT stratum_subtree_tenant_ids() AS ids"),
        "subtree",
      );
      expect([...res.rows[0].ids].sort()).toEqual([ids.a, ids.a1].sort());
    });
  });

  describe("an application role that keeps the legacy write grants", () => {
    it("cannot insert a global api key with app.bypass_rls on", async () => {
      const code = await errorCode(() =>
        withBypassAndTenant(widePool, ids.a, (c) =>
          c.query(
            `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, name) VALUES (NULL, repeat('b', 64), 'sk_', 'minted')`,
          ),
        ),
      );
      expect(code).toBe("42501");
    });

    it("reads only tenant A's api keys with app.bypass_rls on", async () => {
      const res = await withBypassAndTenant(widePool, ids.a, (c) => c.query("SELECT tenant_id FROM api_keys"));
      expect(res.rows.map((r) => r.tenant_id)).toEqual([ids.a]);
    });

    it("cannot move tenant A under tenant B with app.bypass_rls on", async () => {
      const code = await errorCode(() =>
        withBypassAndTenant(widePool, ids.a, (c) =>
          c.query("UPDATE tenants SET parent_id = $1 WHERE id = $2", [ids.b, ids.a]),
        ),
      );
      expect(code).toBe("42501");
    });

    it("cannot read or write regions", async () => {
      const read = await withBypassAndTenant(widePool, ids.a, (c) => c.query("SELECT id FROM regions"));
      expect(read.rows).toEqual([]);
      const code = await errorCode(() =>
        withBypassAndTenant(widePool, ids.a, (c) =>
          c.query(`INSERT INTO regions (display_name, slug) VALUES ('Evil', 'atk_evil')`),
        ),
      );
      expect(code).toBe("42501");
    });
  });

  describe("the setting app.bypass_rls", () => {
    it("admits no row without a tenant context", async () => {
      const res = await withBypassAndTenant(appPool, null, (c) => c.query("SELECT id FROM tenants"));
      expect(res.rows).toEqual([]);
      const regions = await withBypassAndTenant(widePool, null, (c) => c.query("SELECT slug FROM regions"));
      expect(regions.rows).toEqual([]);
    });
  });

  describe("the catalog", () => {
    const STRATUM_RLS_TABLES = [...APP_READ_TABLES, "api_keys", "tenant_domains", "webhooks", "regions"];

    it("enables and forces row-level security on every Stratum table", async () => {
      const res = await suPool.query<{ relname: string; on: boolean; forced: boolean }>(
        `SELECT relname, relrowsecurity AS on, relforcerowsecurity AS forced
           FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`,
        [STRATUM_RLS_TABLES],
      );
      expect(res.rows.map((r) => r.relname).sort()).toEqual([...STRATUM_RLS_TABLES].sort());
      for (const row of res.rows) expect(row).toMatchObject({ on: true, forced: true });
    });

    it("gives every Stratum table a control-plane policy for exactly the control role", async () => {
      const res = await suPool.query<{ tablename: string; roles: string[]; cmd: string; qual: string; with_check: string; permissive: string }>(
        `SELECT tablename, roles::text[] AS roles, cmd, qual, with_check, permissive
           FROM pg_policies WHERE schemaname = 'public' AND policyname = 'stratum_control_plane'`,
      );
      expect(res.rows.map((r) => r.tablename).sort()).toEqual([...STRATUM_RLS_TABLES].sort());
      for (const row of res.rows) {
        expect(row).toMatchObject({ roles: [control], cmd: "ALL", qual: "true", with_check: "true", permissive: "PERMISSIVE" });
      }
    });

    it("reads app.bypass_rls in no policy", async () => {
      const res = await suPool.query<{ tablename: string; policyname: string; qual: string | null; with_check: string | null }>(
        `SELECT tablename, policyname, qual, with_check FROM pg_policies
          WHERE schemaname = 'public' AND tablename = ANY($1)`,
        [STRATUM_RLS_TABLES],
      );
      const names = new Set<string>();
      for (const p of res.rows) {
        names.add(p.policyname);
        for (const expr of [p.qual, p.with_check]) {
          expect({ policy: `${p.tablename}.${p.policyname}`, direct: /bypass_rls|stratum_legacy_bypass/.test(expr ?? "") }).toEqual({
            policy: `${p.tablename}.${p.policyname}`,
            direct: false,
          });
        }
      }
      expect([...names].sort()).toEqual(
        ["stratum_control_plane", "tenant_isolation", "tenant_subtree_read"].sort(),
      );
    });

    it("owns every SECURITY DEFINER helper by the control role and sets no app.* setting in any Stratum function", async () => {
      const res = await suPool.query<{ proname: string; definer: boolean; owner: string; config: string[] | null }>(
        `SELECT p.proname, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
            AND p.proname IN ('stratum_subtree_tenant_ids', 'refuse_tenant_parent_cycle', 'refuse_tenant_tree_column_change')`,
      );
      const byName = Object.fromEntries(res.rows.map((r) => [r.proname, r]));
      for (const name of ["stratum_subtree_tenant_ids", "refuse_tenant_parent_cycle"]) {
        expect(byName[name]).toMatchObject({ definer: true, owner: control });
      }
      expect(byName.refuse_tenant_tree_column_change).toMatchObject({ definer: false });
      for (const row of res.rows) {
        expect({ fn: row.proname, app: (row.config ?? []).filter((c) => c.startsWith("app.")) }).toEqual({
          fn: row.proname,
          app: [],
        });
      }
    });

    it("grants PUBLIC nothing on the Stratum tables", async () => {
      const res = await suPool.query(
        `SELECT c.relname, a.privilege_type
           FROM pg_class c, aclexplode(c.relacl) a
          WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND a.grantee = 0`,
        [STRATUM_RLS_TABLES],
      );
      expect(res.rows).toEqual([]);
    });
  });
});
}
