/**
 * The readiness checks for 2.0 of `stratum doctor`. Every query runs in a
 * read-only transaction. No action or item names a connection URL or a stored
 * secret.
 */
import type pg from "pg";
import {
  PINNED_SEARCH_PATH,
  RENAMED_MIGRATION_NAMES,
  STRATUM_CONTROL_ROLE,
  adminLoginIssues,
  ancestryLtreeDependents,
  changedLegacyPolicies,
  controlPolicyGaps,
  integrityProblems,
  is20Schema,
  legacyBypassReferences,
  legacySwitchOn,
  migrationNames,
  ownerStatements,
  readsEveryRow,
  stratumSchemas,
} from "@stratum-hq/lib";
import { quoteIdent } from "../utils/db.js";

/** The line of one readiness check. The first detail of a failure is its action. */
export interface ReadinessResult {
  status: "pass" | "fail";
  label: string;
  summary: string;
  details?: string[];
}

export interface ReadinessOptions {
  /** The pool of --database-url. */
  pool: pg.Pool;
  /** The pool of --admin-database-url, when given. */
  adminPool?: pg.Pool;
  /** The value of --control-role. */
  controlRole?: string;
}

const KEY_ROTATION_DOCS = "https://docs.stratum-hq.org/guides/hardening-roles/#api-key-hashes";

/** The names that `db roles` and `db lock` accept for a schema or a login. */
const PLAIN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const NEEDS_ADMIN = "Pass --admin-database-url <url> with the admin login, a member of the control role";

/** The action when a GRANT or an owner change would name the application login. */
export const SEPARATE_LOGIN =
  "The admin login must be a login of its own, not the login of --database-url. " +
  "See https://docs.stratum-hq.org/guides/hardening-roles/";

async function readOnly<T>(db: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL search_path = ${PINNED_SEARCH_PATH}`);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function cannotRun(label: string, reason: string): ReadinessResult {
  return { status: "fail", label, summary: "Could not run", details: [NEEDS_ADMIN, reason] };
}

export function serverVersionCheck(versionNum: number): ReadinessResult {
  const label = "Server version";
  const version = `${Math.floor(versionNum / 10000)}.${versionNum % 10000}`;
  if (versionNum >= 160000) return { status: "pass", label, summary: `PostgreSQL ${version}` };
  return {
    status: "fail",
    label,
    summary: `PostgreSQL ${version} is older than PostgreSQL 16`,
    details: ["Upgrade the server to PostgreSQL 16 or later"],
  };
}

export function nodeVersionCheck(version: string): ReadinessResult {
  const label = "Node.js version";
  const [major, minor] = version.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 12)) return { status: "pass", label, summary: `Node.js ${version}` };
  return {
    status: "fail",
    label,
    summary: `Node.js ${version} is older than 22.12`,
    details: ["Upgrade Node.js to 22.12 or later"],
  };
}

/** What one check found in one place: the items to name under its action. */
interface Finding {
  action: string;
  items: string[];
}

/**
 * Run `check` once for each schema, each in its own transaction, so that an
 * error in one schema does not stop the others.
 */
async function inEachSchema(
  db: pg.Pool,
  label: string,
  pass: string,
  schemas: readonly string[],
  check: (client: pg.PoolClient, schema: string) => Promise<Finding[]>,
): Promise<ReadinessResult> {
  if (schemas.length === 0) {
    return cannotRun(label, "No schema with Stratum tables was found; run the Stratum migrations");
  }
  const byAction = new Map<string, string[]>();
  const errors: string[] = [];
  const failed: string[] = [];
  for (const schema of schemas) {
    const name = `schema ${quoteIdent(schema)}`;
    try {
      const findings = await readOnly(db, (client) => check(client, schema));
      if (findings.length > 0) failed.push(name);
      for (const { action, items } of findings) {
        byAction.set(action, [...(byAction.get(action) ?? []), ...items]);
      }
    } catch (err) {
      failed.push(name);
      errors.push(`${name}: could not run: ${message(err)}`);
    }
  }
  if (failed.length === 0) return { status: "pass", label, summary: pass };
  const details = [...byAction].flatMap(([action, items]) => [action, ...items]);
  if (errors.length > 0) details.push(...errors, NEEDS_ADMIN);
  return { status: "fail", label, summary: `Failed in ${failed.join(", ")}`, details };
}

async function migrationFindings(client: pg.PoolClient, schema: string): Promise<Finding[]> {
  const res = await client.query<{ name: string }>(`SELECT name FROM ${quoteIdent(schema)}._migrations`);
  const applied = new Set(res.rows.map((r) => r.name));
  const known = migrationNames();
  const missing = known.filter((n) => !applied.has(n));
  const unknown = [...applied].filter((n) => !known.includes(n) && !RENAMED_MIGRATION_NAMES.includes(n)).sort();
  const findings: Finding[] = [];
  if (missing.length > 0) {
    findings.push({
      action:
        "Run the migrations of 1.11 on the admin login: call migrate() (migrateAllSchemas() for tenant schemas), " +
        "or start the control plane",
      items: [`schema ${quoteIdent(schema)}: missing ${missing.join(", ")}`],
    });
  }
  if (unknown.length > 0) {
    findings.push({
      action: "Use a newer release of @stratum-hq/cli: this release does not know these migrations",
      items: [`schema ${quoteIdent(schema)}: ${unknown.join(", ")}`],
    });
  }
  return findings;
}

/**
 * Report whether --admin-database-url has the login of --database-url and that
 * login is not a superuser. A grant to it would give the application the
 * rights of the admin login.
 */
export async function sharesAppLogin({ pool, adminPool }: ReadinessOptions): Promise<boolean> {
  if (adminPool === undefined) return false;
  const sql = "SELECT current_user::text AS name, rolsuper AS superuser FROM pg_catalog.pg_roles WHERE rolname = current_user";
  const [app, admin] = await Promise.all(
    [pool, adminPool].map((p) => p.query<{ name: string; superuser: boolean }>(sql)),
  );
  return !admin.rows[0].superuser && app.rows[0].name === admin.rows[0].name;
}

/**
 * Return the schemas that have Stratum tables when public is not one of them,
 * else an empty list.
 */
export async function schemasOutsidePublic({ pool, adminPool }: ReadinessOptions): Promise<string[]> {
  const schemas = await readOnly(adminPool ?? pool, stratumSchemas);
  return schemas.includes("public") ? [] : schemas;
}

async function adminLoginCheck(db: pg.Pool, control: string, shared: boolean): Promise<ReadinessResult> {
  const label = "Admin login";
  const res = await readOnly(db, (client) =>
    client.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS found", [control]),
  );
  const issues = await adminLoginIssues(db, control);
  if (issues.length === 0) return { status: "pass", label, summary: `Can act as the control role ${control}` };
  return {
    status: "fail",
    label,
    summary: "The admin login cannot act as the control role",
    details: !res.rows[0].found
      ? [`The control role ${quoteIdent(control)} does not exist. Run: stratum db roles --apply (as a superuser)`]
      : shared
        ? [SEPARATE_LOGIN]
        : issues,
  };
}

/**
 * The command or statement that applies the control role to `schema`.
 * `flagged` says that the operator named the control role with --control-role.
 */
function applyAction(schema: string, control: string, flagged: boolean, adminRole: string | undefined): string {
  if (!PLAIN_NAME.test(schema)) {
    return (
      "Run as a superuser: " +
      `SELECT ${quoteIdent(schema)}.stratum_apply_control_role(${literal(control)}, ${literal(schema)});`
    );
  }
  const admin = adminRole !== undefined && PLAIN_NAME.test(adminRole) ? ` --admin-role ${adminRole}` : "";
  const role = flagged ? ` --control-role ${control}` : "";
  return `Run: stratum db roles --apply --schema ${schema}${role}${admin} --database-url <superuser url>`;
}

/** The command or statement that turns the legacy switch of `schema` off. */
function lockAction(schema: string): string {
  if (!PLAIN_NAME.test(schema)) {
    return (
      "Run as a member of the control role: " +
      `UPDATE ${quoteIdent(schema)}.stratum_security SET legacy_guc_bypass = false, updated_at = now();`
    );
  }
  return `Run: stratum db lock --schema ${schema} --admin-database-url <url of the admin login>`;
}

async function assertReadsEveryRow(client: pg.PoolClient, schema: string, table: string): Promise<void> {
  if (await readsEveryRow(client, schema, table)) return;
  throw new Error(`row-level security hides rows of ${table} from this login`);
}

/** Return the schemas that the 2.0 migration has not changed. */
async function schemasBelow20(db: pg.Pool, schemas: readonly string[]): Promise<string[]> {
  const below: string[] = [];
  for (const schema of schemas) {
    // A login that cannot read _migrations leaves the schema in the list, so that its checks fail.
    const done = await readOnly(db, (client) => is20Schema(client, schema)).catch(() => false);
    if (!done) below.push(schema);
  }
  return below;
}

/** Report whether every schema with Stratum tables is on the 2.0 schema. */
export async function isMigratedTo20({ pool, adminPool }: ReadinessOptions): Promise<boolean> {
  const db = adminPool ?? pool;
  const schemas = await readOnly(db, stratumSchemas);
  return schemas.length > 0 && (await schemasBelow20(db, schemas)).length === 0;
}

/** Run a check; an error makes it a failure, never a pass. */
async function guarded(label: string, run: () => Promise<ReadinessResult>): Promise<ReadinessResult> {
  try {
    return await run();
  } catch (err) {
    return cannotRun(label, message(err));
  }
}

/** Run the 12 readiness checks, in the order of the table in the docs. */
export async function readinessChecks(options: ReadinessOptions): Promise<ReadinessResult[]> {
  const { pool, adminPool } = options;
  const db = adminPool ?? pool;
  let schemas: string[] = [];
  let control = options.controlRole ?? STRATUM_CONTROL_ROLE;
  let me: { name: string; superuser: boolean; admin: boolean } | undefined;
  let setupError: string | undefined;
  let shared = false;
  try {
    shared = await sharesAppLogin(options);
    schemas = await schemasBelow20(db, await readOnly(db, stratumSchemas));
    await readOnly(db, async (client) => {
      const res = await client.query<{ role: string | null; name: string; superuser: boolean }>(
        // The most frequent role, so that one changed policy does not decide it.
        `SELECT (SELECT r::text FROM pg_policies p, unnest(p.roles) r
                  WHERE p.policyname = 'stratum_control_plane' AND r <> 'public'
                  GROUP BY r ORDER BY count(*) DESC, r LIMIT 1) AS role,
                current_user::text AS name, rolsuper AS superuser
           FROM pg_roles WHERE rolname = current_user`,
      );
      const row = res.rows[0];
      control = options.controlRole ?? row.role ?? STRATUM_CONTROL_ROLE;
      const member = await client.query<{ usage: boolean }>(
        "SELECT pg_has_role(current_user, oid, 'USAGE') AS usage FROM pg_roles WHERE rolname = $1",
        [control],
      );
      // Without --admin-database-url, the login of --database-url counts as
      // the admin login only when it already has the rights of one. A GRANT
      // to the application login would remove its tenant isolation.
      const admin = adminPool !== undefined || row.superuser || member.rows[0]?.usage === true;
      me = { name: row.name, superuser: row.superuser, admin };
    });
  } catch (err) {
    setupError = message(err);
  }

  const notAdmin = "The login of --database-url is not a member of the control role";
  const needsLogin = async (label: string, run: () => Promise<ReadinessResult>): Promise<ReadinessResult> =>
    me?.admin ? guarded(label, run) : cannotRun(label, setupError ?? notAdmin);
  const perSchema = (label: string, pass: string, check: (c: pg.PoolClient, s: string) => Promise<Finding[]>) =>
    guarded(label, () => {
      if (setupError !== undefined) throw new Error(setupError);
      return inEachSchema(db, label, pass, schemas, check);
    });
  const items = (action: string, schema: string, found: string[]): Finding[] =>
    found.length === 0 ? [] : [{ action, items: found.map((f) => `schema ${quoteIdent(schema)}: ${f}`) }];

  const adminRole = adminPool !== undefined && me && !me.superuser && !shared ? me.name : undefined;
  const apply = (schema: string) => applyAction(schema, control, options.controlRole !== undefined, adminRole);

  return [
    await perSchema("Migrations", "All 1.x migrations are applied", migrationFindings),
    await needsLogin("Admin login", () => adminLoginCheck(db, control, shared)),
    await needsLogin("Owner", () =>
      perSchema("Owner", "The admin login owns the Stratum tables", async (client, schema) => {
        const statements = await ownerStatements(client, schema);
        if (statements.length === 0) return [];
        if (!shared) return [{ action: "Run as a superuser:", items: statements }];
        return items(SEPARATE_LOGIN, schema, [`${statements.length} Stratum table(s) with another owner`]);
      }),
    ),
    await perSchema("Integrity", "No object that Stratum did not create", async (client, schema) =>
      items(
        "Remove each object, or restore the Stratum function from the migrations:",
        schema,
        await integrityProblems(client, schema),
      ),
    ),
    await perSchema("Control role", "Applied", async (client, schema) => {
      const gaps = await controlPolicyGaps(client, schema, control);
      if (gaps.length === 0) return [];
      // db roles refuses a database whose policies name two control roles.
      const drops = gaps
        .filter((g) => g.otherRole)
        .map((g) => ({
          action:
            "Run as a superuser first: " +
            `DROP POLICY stratum_control_plane ON ${quoteIdent(schema)}.${quoteIdent(g.table)};`,
          items: [],
        }));
      return [...drops, ...items(apply(schema), schema, [gaps.map((g) => g.table).join(", ")])];
    }),
    await perSchema("Legacy switch", "Off", async (client, schema) => {
      await assertReadsEveryRow(client, schema, "stratum_security");
      return (await legacySwitchOn(client, schema)) ? [{ action: lockAction(schema), items: [] }] : [];
    }),
    await guarded("Policies", async () => {
      if (setupError !== undefined) throw new Error(setupError);
      const found = await readOnly(db, async (client) =>
        legacyBypassReferences(client, await stratumSchemas(client)),
      );
      const details =
        found.length === 0
          ? []
          : ["Change or drop each one, so that it does not read app.bypass_rls or call stratum_legacy_bypass():", ...found];
      let count = found.length;
      for (const schema of schemas) {
        const changed = await changedLegacyPolicies(db, schema);
        if (changed.length > 0) details.push(apply(schema), ...changed);
        count += changed.length;
      }
      const label = "Policies";
      if (count === 0) return { status: "pass", label, summary: "No policy or function uses the legacy path" };
      return { status: "fail", label, summary: `${count} object(s) use the legacy path`, details };
    }),
    await perSchema("Legacy key hashes", "No active API key needs rotation", async (client, schema) => {
      // The key count is read first, so that a login that cannot read the keys
      // never passes this check.
      await assertReadsEveryRow(client, schema, "api_keys");
      const res = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${quoteIdent(schema)}.api_keys
          WHERE hash_version = 1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      );
      const { count } = res.rows[0];
      if (count === 0) return [];
      // The CLI cannot know whether the application has a secret.
      const action = process.env.STRATUM_API_KEY_HMAC_SECRET
        ? `Rotate these keys: ${KEY_ROTATION_DOCS}`
        : "Set STRATUM_API_KEY_HMAC_SECRET to the value that the application uses, and run this command again. " +
          "If the application has no secret, set one for it first";
      return items(action, schema, [`${count} active key(s) with a legacy hash`]);
    }),
    await perSchema("Path column", "Nothing outside Stratum uses ancestry_ltree", async (client, schema) =>
      items(
        "Change or drop each object, so that it does not use tenants.ancestry_ltree:",
        schema,
        await ancestryLtreeDependents(client, schema),
      ),
    ),
    await guarded("Server version", async () => {
      const res = await db.query<{ server_version_num: string }>("SHOW server_version_num");
      return serverVersionCheck(Number(res.rows[0].server_version_num));
    }),
    await perSchema("Webhooks", "No webhook subscribes to tenant.purged", async (client, schema) => {
      await assertReadsEveryRow(client, schema, "webhooks");
      const res = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM ${quoteIdent(schema)}.webhooks WHERE 'tenant.purged' = ANY (events) ORDER BY id`,
      );
      return items(
        "Remove tenant.purged from the events of each webhook (updateWebhook), or delete the webhook:",
        schema,
        res.rows.map((r) => `webhook ${r.id}`),
      );
    }),
    nodeVersionCheck(process.versions.node),
  ];
}
