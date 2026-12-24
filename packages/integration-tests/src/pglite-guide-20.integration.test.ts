import { describe, it, expect, afterAll, vi } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PGlite, type PGliteInterface } from "@electric-sql/pglite";
import { ltree } from "@electric-sql/pglite/contrib/ltree";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { createPglitePool, createRestrictedPool } from "@stratum-hq/db-adapters/pglite";
import { Stratum } from "@stratum-hq/lib";
import { installPublished1x, publishedLib1x } from "./helpers/published-1x.js";

/**
 * The PGlite steps of the migration guide, run from the code of the guide, on a
 * data directory that PGlite 0.4 and the published 1.11 library made. It needs
 * no database server.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GUIDE = path.join(ROOT, "website/src/content/docs/guides/v2-migration.mdx");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-pglite-guide-"));

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

/** Return the code block of the guide that has the title `title`. */
function guideScript(title: string): string {
  const guide = fs.readFileSync(GUIDE, "utf8");
  const block = new RegExp(`^( *)\`\`\`js title="${title}"\\n([\\s\\S]*?)^ *\`\`\`$`, "m").exec(guide);
  if (!block) throw new Error(`The guide has no code block ${title}`);
  return block[2].replaceAll(new RegExp(`^${block[1]}`, "gm"), "");
}

/**
 * Run a script of the guide in `work`. The script resolves each package in
 * `modules`, a map from the package name to its directory.
 */
async function runGuideScript(title: string, modules: Record<string, string>, cwd = work): Promise<void> {
  const project = fs.mkdtempSync(path.join(work, "project-"));
  for (const [name, target] of Object.entries(modules)) {
    const at = path.join(project, "node_modules", name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, "junction");
  }
  const script = path.join(project, title);
  fs.writeFileSync(script, guideScript(title));
  await promisify(execFile)(process.execPath, [script], { cwd });
}

/** The rows, roles, grants, policies and owners of a database, in a fixed order. */
async function snapshot(db: PGliteInterface): Promise<Record<string, unknown[]>> {
  const queries: Record<string, string> = {
    tenants: "SELECT to_jsonb(t) - 'ancestry_ltree' AS row FROM tenants t ORDER BY id",
    config: "SELECT * FROM config_entries ORDER BY id",
    apiKeys: "SELECT * FROM api_keys ORDER BY id",
    audit: "SELECT * FROM audit_logs ORDER BY id",
    notes: "SELECT * FROM notes ORDER BY id",
    sequences: `SELECT sequencename, sequenceowner, last_value::text FROM pg_sequences
                  WHERE sequencename <> '_migrations_id_seq' ORDER BY sequencename`,
    owners: `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S')
                AND c.relname <> 'stratum_security' ORDER BY c.relname`,
    grants: `SELECT c.relname, a.grantee::regrole::text AS grantee, a.privilege_type
               FROM pg_class c, aclexplode(c.relacl) a
              WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S')
                AND c.relname <> 'stratum_security' ORDER BY 1, 2, 3`,
    defaultGrants: `SELECT d.defaclobjtype, a.grantee::regrole::text AS grantee, a.privilege_type
                      FROM pg_default_acl d, aclexplode(d.defaclacl) a ORDER BY 1, 2, 3`,
    appPolicies: "SELECT * FROM pg_policies WHERE tablename = 'notes' ORDER BY policyname",
    policyNames: `SELECT tablename, policyname FROM pg_policies
                   WHERE policyname <> 'stratum_legacy_bypass' AND tablename <> 'stratum_security' ORDER BY 1, 2`,
    roles: `SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls
              FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY rolname`,
    memberships: `SELECT m.roleid::regrole::text AS role, m.member::regrole::text AS member, m.inherit_option, m.set_option
                    FROM pg_auth_members m WHERE m.member::regrole::text !~ '^pg_' ORDER BY 1, 2`,
  };
  // PGlite 0.4 takes the time zone of the session from the computer, and 0.6 does not.
  await db.query("SET TimeZone = 'UTC'");
  const result: Record<string, unknown[]> = {};
  for (const [name, sql] of Object.entries(queries)) result[name] = (await db.query(sql)).rows;
  return result;
}

describe("the PGlite steps of the migration guide", () => {
  it("move a PGlite 0.4 directory of 1.x to PGlite 0.6 and 2.0 with its rows", async () => {
    vi.stubEnv("STRATUM_ENCRYPTION_KEY", "pglite-guide-test-key-0123456789abcdef");

    // A 1.x application: the published library and adapter on PGlite 0.4.
    const published = await installPublished1x();
    const require1x = createRequire(path.join(published, "package.json"));
    const lib1x = await publishedLib1x();
    const adapter1x = require1x("@stratum-hq/db-adapters/pglite") as typeof import("@stratum-hq/db-adapters/pglite");
    const { PGlite: PGlite1x } = require1x("@electric-sql/pglite") as typeof import("@electric-sql/pglite");
    const extensions1x = {
      ...(require1x("@electric-sql/pglite/contrib/ltree") as { ltree: typeof ltree }),
      ...(require1x("@electric-sql/pglite/contrib/uuid_ossp") as { uuid_ossp: typeof uuid_ossp }),
    };
    const dir1x = path.join(work, "data");

    const before = new PGlite1x({ dataDir: dir1x, extensions: extensions1x });
    const adminPool = await adapter1x.createPglitePool(before);
    // The published 1.x library accepts one pool; the types here are those of this repository.
    const options1x = { pool: adminPool, autoMigrate: true } as unknown as ConstructorParameters<typeof lib1x.Stratum>[0];
    const old = new lib1x.Stratum(options1x);
    await old.initialize();
    await adapter1x.createRestrictedPool(adminPool);
    const audit = { actor_id: "operator", actor_type: "system" as const };
    const root = await old.createTenant({ name: "Root", slug: "root" }, audit);
    const child = await old.createTenant({ name: "Child", slug: "child", parent_id: root.id }, audit);
    const leaf = await old.createTenant({ name: "Leaf", slug: "leaf", parent_id: child.id }, audit);
    await old.setConfig(root.id, "seats", { value: 5 }, audit);
    await old.setConfig(root.id, "token", { value: "s3cret", sensitive: true }, audit);
    const apiKey = await old.createApiKey(child.id, "ci");
    // A table of the application, with a tenant policy, a role that owns it and a second role.
    await before.exec(`
      CREATE ROLE notes_owner NOLOGIN;
      CREATE ROLE reporting NOLOGIN;
      GRANT stratum_app TO reporting;
      CREATE TABLE notes (id serial PRIMARY KEY, tenant_id uuid NOT NULL, body text);
      ALTER TABLE notes OWNER TO notes_owner;
      ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
      ALTER TABLE notes FORCE ROW LEVEL SECURITY;
      CREATE POLICY notes_tenant ON notes
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
      INSERT INTO notes (tenant_id, body) VALUES ('${root.id}', 'root note'), ('${leaf.id}', 'leaf note');
      CREATE SEQUENCE invoice_number START 100;
      SELECT nextval('invoice_number'), nextval('invoice_number');
    `);
    await before.close();

    const tools = {
      "@electric-sql/pglite": path.join(published, "node_modules/@electric-sql/pglite"),
      "@electric-sql/pglite-tools": path.join(published, "node_modules/@electric-sql/pglite-tools"),
      "@stratum-hq/lib": path.join(published, "node_modules/@stratum-hq/lib"),
      "@stratum-hq/db-adapters": path.join(published, "node_modules/@stratum-hq/db-adapters"),
    };
    await runGuideScript("dump-1x.mjs", tools);

    // The state that the dump holds: after the first script, which runs the 1.11 steps.
    const dumped = new PGlite1x({ dataDir: dir1x, extensions: extensions1x });
    const expected = await snapshot(dumped);
    await dumped.close();

    // PGlite 0.6 refuses the 0.4 directory with the error that the guide quotes.
    const refused = path.join(work, "data-refused");
    fs.cpSync(dir1x, refused, { recursive: true });
    await expect(PGlite.create({ dataDir: refused })).rejects.toThrow("PGlite failed to initialize properly");

    const current = {
      "@electric-sql/pglite": path.dirname(path.dirname(createRequire(import.meta.url).resolve("@electric-sql/pglite"))),
      "@stratum-hq/lib": path.join(ROOT, "packages/lib"),
      "@stratum-hq/db-adapters": path.join(ROOT, "packages/db-adapters"),
    };
    await runGuideScript("migrate-2.0.mjs", current);
    await expect(runGuideScript("migrate-2.0.mjs", current)).rejects.toThrow("./data-2.0 exists");

    const dataDir = path.join(work, "data-2.0");
    const db = new PGlite({ dataDir, extensions: { ltree, uuid_ossp } });
    expect(await snapshot(db)).toEqual(expected);

    const movedPool = await createPglitePool(db);
    const restricted = await createRestrictedPool(movedPool);
    const stratum = new Stratum({ adminPool: movedPool, pool: restricted });
    const moved = await stratum.getTenant(leaf.id);
    expect(moved.ancestry_path).toBe(`/${root.id}/${child.id}`);
    expect(moved).not.toHaveProperty("ancestry_ltree");
    const config = await stratum.resolveConfig(leaf.id, { revealSensitive: true });
    expect(config.seats.value).toBe(5);
    expect(config.token.value).toBe("s3cret");
    expect((await stratum.validateApiKey(apiKey.plaintext_key))?.tenant_id).toBe(child.id);

    // The policy of the application still limits the application role.
    const client = await restricted.connect();
    await client.query("SELECT set_config('app.current_tenant_id', $1, false)", [leaf.id]);
    expect((await client.query("SELECT body FROM notes")).rows).toEqual([{ body: "leaf note" }]);
    client.release();
    expect((await movedPool.query("SELECT nextval('invoice_number') AS n")).rows).toEqual([{ n: "102" }]);
    expect((await movedPool.query("INSERT INTO notes (tenant_id) VALUES ($1) RETURNING id", [root.id])).rows).toEqual([
      { id: 3 },
    ]);

    // The time zone that the guide sets stays after the reset of the session and in the next instance.
    await db.close();
    const zone = "SELECT current_setting('TimeZone') AS zone";
    const extensions = { ltree, uuid_ossp };
    const zoned = await createPglitePool({ dataDir, extensions, postgresqlconf: "timezone = 'Europe/Berlin'" });
    await zoned.query(zone);
    expect((await zoned.query(zone)).rows).toEqual([{ zone: "Europe/Berlin" }]);
    expect((await (await createRestrictedPool(zoned)).query(zone)).rows).toEqual([{ zone: "Europe/Berlin" }]);
    await zoned.end();
    const again = new PGlite({ dataDir, extensions });
    expect((await again.query(zone)).rows).toEqual([{ zone: "Europe/Berlin" }]);

    // The last part of the guide: after the drop, PGlite needs no extension.
    await again.exec('DROP EXTENSION "ltree"; DROP EXTENSION "uuid-ossp";');
    await again.close();
    const plain = new PGlite({ dataDir });
    const { rows } = await plain.query<{ name: string }>("SELECT name FROM tenants ORDER BY depth");
    expect(rows.map((r) => r.name)).toEqual(["Root", "Child", "Leaf"]);
    await plain.close();

    // A view of the application on the removed column: migrate() refuses, and the
    // third script of the guide continues without a new restore.
    const withView = new PGlite1x({ dataDir: dir1x, extensions: extensions1x });
    await withView.exec("CREATE VIEW tenant_paths AS SELECT id, ancestry_ltree FROM tenants");
    await withView.close();
    await runGuideScript("dump-1x.mjs", tools);
    fs.rmSync(dataDir, { recursive: true });
    await expect(runGuideScript("migrate-2.0.mjs", current)).rejects.toThrow(
      /2\.0 migration changed nothing:[\s\S]*tenant_paths/,
    );
    await runGuideScript("fix-2.0.mjs", current);
    const fixed = new PGlite({ dataDir, extensions });
    expect((await fixed.query("SELECT 1 FROM _migrations WHERE name LIKE '100\\_%'")).rows).toHaveLength(1);
    await fixed.close();

    // Without ./data, the first script stops and makes no directory.
    const empty = fs.mkdtempSync(path.join(work, "empty-"));
    await expect(runGuideScript("dump-1x.mjs", tools, empty)).rejects.toThrow("is not a PGlite data directory");
    expect(fs.readdirSync(empty)).toEqual([]);
  }, 300_000);
});
