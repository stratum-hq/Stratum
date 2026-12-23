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
  controlRoleBlockers,
  controlRoleProblems,
  integrityProblems,
  is20Schema,
  legacyBypassReferences,
  legacySwitchOn,
  membershipRevokes,
  migrationNames,
  missingObjects,
  ownerStatements,
  policyDifferences,
  readsEveryRow,
  stratumSchemas,
  type PolicyDifference,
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

/** The form of the names of the 1.x migrations. A name of another form is from the application. */
const MIGRATION_1X_NAME = /^0\d{2}_/;

/** The names that `db roles` and `db lock` accept for a schema or a login. */
const PLAIN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const NEEDS_ADMIN = "Pass --admin-database-url <url> with the admin login, a member of the control role";

const SEPARATE_LOGIN =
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

const CHOOSE_CONTROL_ROLE =
  "The login of --database-url must not be the control role. Pass --control-role <role> with a role that cannot " +
  "log in, or remove --control-role";

const REPAIR_CONTROL_ROLE = 'Repair the control role first: do the actions of the check "Control role", then run this command again';

/**
 * Run `check` once for each schema, each in its own transaction, so that an
 * error in one schema does not stop the others. `global` holds the findings
 * that concern no single schema. Their actions come first.
 */
async function inEachSchema(
  db: pg.Pool,
  label: string,
  pass: string,
  schemas: readonly string[],
  check: (client: pg.PoolClient, schema: string) => Promise<Finding[]>,
  global: readonly Finding[] = [],
): Promise<ReadinessResult> {
  if (schemas.length === 0) {
    return cannotRun(label, "No schema with Stratum tables was found; run the Stratum migrations");
  }
  const byAction = new Map<string, string[]>(global.map((f) => [f.action, f.items]));
  const errors: string[] = [];
  const failed: string[] = [];
  for (const schema of schemas) {
    const name = `schema ${quoteIdent(schema)}`;
    try {
      const findings = await readOnly(db, (client) => check(client, schema));
      if (findings.length > 0) failed.push(name);
      for (const { action, items } of findings) {
        byAction.set(action, [...new Set([...(byAction.get(action) ?? []), ...items])]);
      }
    } catch (err) {
      failed.push(name);
      errors.push(`${name}: could not run: ${message(err)}`);
    }
  }
  if (failed.length === 0 && global.length === 0) return { status: "pass", label, summary: pass };
  const details = [...byAction].flatMap(([action, items]) => [action, ...items]);
  if (errors.length > 0) details.push(...errors, NEEDS_ADMIN);
  const summary = failed.length === 0 ? "Failed for the database" : `Failed in ${failed.join(", ")}`;
  return { status: "fail", label, summary, details };
}

async function migrationFindings(client: pg.PoolClient, schema: string): Promise<Finding[]> {
  const lost = (objects: string[]): Finding => ({
    action:
      "Restore each object from a backup. Its migration is recorded, so migrate() does not create the object again:",
    items: [`schema ${quoteIdent(schema)}: missing ${objects.join(", ")}`],
  });
  const absent = await missingObjects(client, schema, []);
  if (absent.includes("table _migrations")) return [lost(absent)];
  const res = await client.query<{ name: string }>(`SELECT name FROM ${quoteIdent(schema)}._migrations`);
  const applied = new Set(res.rows.map((r) => r.name));
  const known = migrationNames();
  const missing = known.filter((n) => !applied.has(n));
  const unknown = [...applied]
    .filter((n) => MIGRATION_1X_NAME.test(n) && !known.includes(n) && !RENAMED_MIGRATION_NAMES.includes(n))
    .sort();
  const findings: Finding[] = [];
  if (missing.length > 0) {
    findings.push({
      action:
        "Run the migrations of 1.11 on the admin login: call migrate() (migrateAllSchemas() for tenant schemas), " +
        "or start the control plane",
      items: [`schema ${quoteIdent(schema)}: missing ${missing.join(", ")}`],
    });
  }
  const objects = await missingObjects(client, schema, missing);
  if (objects.length > 0) findings.push(lost(objects));
  if (unknown.length > 0) {
    findings.push({
      action: "Use a newer release of @stratum-hq/cli: this release does not know these migrations",
      items: [`schema ${quoteIdent(schema)}: ${unknown.join(", ")}`],
    });
  }
  return findings;
}

/** The login of --database-url, and the login that the checks count as the admin login. */
interface Logins {
  app: string;
  admin: string;
  adminSuperuser: boolean;
  /** True when --admin-database-url is given. */
  adminGiven: boolean;
}

async function readLogins({ pool, adminPool }: ReadinessOptions): Promise<Logins> {
  const sql = "SELECT current_user::text AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user";
  const [app, admin] = await Promise.all(
    [pool, adminPool ?? pool].map((db) => readOnly(db, (c) => c.query<{ name: string; superuser: boolean }>(sql))),
  );
  return {
    app: app.rows[0].name,
    admin: admin.rows[0].name,
    adminSuperuser: admin.rows[0].superuser,
    adminGiven: adminPool !== undefined,
  };
}

/**
 * The one rule for each statement that gives a right to the admin login: a
 * GRANT, an owner change, or --admin-role. It must never give the application
 * login that right, directly or through a membership, because the application
 * login would lose its tenant isolation.
 *
 * @returns The lines to print in place of the statement, or undefined when
 * the statement is safe.
 */
async function insteadOfAdminRight(db: pg.Pool, logins: Logins): Promise<string[] | undefined> {
  if (!logins.adminGiven) return logins.adminSuperuser ? undefined : [NEEDS_ADMIN];
  if (logins.app === logins.admin) return logins.adminSuperuser ? undefined : [SEPARATE_LOGIN];
  const revokes = await readOnly(db, (client) => membershipRevokes(client, logins.app, logins.admin));
  if (revokes.length === 0) return undefined;
  return [
    "The login of --database-url is a member of the admin login. Run as a superuser, then run this command again:",
    ...revokes,
  ];
}

/** Return the lines that replace a GRANT to the admin login, or undefined when the GRANT is safe. */
export async function replacementForAdminGrant(options: ReadinessOptions): Promise<string[] | undefined> {
  try {
    return await insteadOfAdminRight(options.adminPool ?? options.pool, await readLogins(options));
  } catch (err) {
    // Nothing shows that the GRANT is safe.
    return [`Could not compare the two logins: ${message(err)}`];
  }
}

/**
 * Return the schemas that have Stratum tables when public is not one of them,
 * else an empty list.
 */
export async function schemasOutsidePublic({ pool, adminPool }: ReadinessOptions): Promise<string[]> {
  const schemas = await readOnly(adminPool ?? pool, stratumSchemas);
  return schemas.includes("public") ? [] : schemas;
}

async function adminLoginCheck(db: pg.Pool, control: string, instead: string[] | undefined): Promise<ReadinessResult> {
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
      ? [`The control role ${quoteIdent(control)} does not exist. Do the actions of the check "Control role"`]
      : (instead ?? issues),
  };
}

/** The command or statement that applies the control role to `schema`. `loginFlags` names the logins. */
function applyAction(schema: string, control: string, loginFlags: string): string {
  if (!PLAIN_NAME.test(schema)) {
    return (
      "Run as a superuser: " +
      `SELECT ${quoteIdent(schema)}.stratum_apply_control_role(${literal(control)}, ${literal(schema)});`
    );
  }
  return `Run: stratum db roles --apply --schema ${schema} --control-role ${control}${loginFlags} --database-url <superuser url>`;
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

/**
 * Return the control role of the database that is not a login of the caller:
 * the role that most policies name, so that one changed policy does not decide
 * it, else the setting stratum.control_role, else the default.
 */
async function findControlRole(client: pg.PoolClient, logins: Logins): Promise<string> {
  const res = await client.query<{ role: string | null }>(
    `SELECT role FROM (
       SELECT r::text AS role, 1 AS source, count(*) AS uses
         FROM pg_policies p, unnest(p.roles) r WHERE p.policyname = 'stratum_control_plane' GROUP BY r
       UNION ALL
       SELECT current_setting('stratum.control_role', true), 2, 0) x
      WHERE role ~ $1 AND role <> 'public' AND role <> ALL ($2::text[])
      ORDER BY source, uses DESC, role LIMIT 1`,
    [PLAIN_NAME.source, [logins.app, logins.admin]],
  );
  return res.rows[0]?.role ?? STRATUM_CONTROL_ROLE;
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

/** Return the schemas that are on the 2.0 schema, and whether these are all schemas with Stratum tables. */
export async function schemasOn20({ pool, adminPool }: ReadinessOptions): Promise<{ schemas: string[]; all: boolean }> {
  const db = adminPool ?? pool;
  const found = await readOnly(db, stratumSchemas);
  const below = await schemasBelow20(db, found);
  return { schemas: found.filter((s) => !below.includes(s)), all: found.length > 0 && below.length === 0 };
}

/** Run a check; an error makes it a failure, never a pass. */
async function guarded(label: string, run: () => Promise<ReadinessResult>): Promise<ReadinessResult> {
  try {
    return await run();
  } catch (err) {
    return cannotRun(label, message(err));
  }
}

/** What the checks know about the database before the first one runs. */
interface Setup {
  schemas: string[];
  control: string;
  /** True when a policy of the control role names the login of --database-url. */
  appWasControl: boolean;
  logins: Logins;
  /** False when the login has no right of an admin login. */
  admin: boolean;
  /** The lines to print in place of a statement that gives a right to the admin login. */
  instead: string[] | undefined;
  /** The action when the login cannot create the temporary tables of the comparison. */
  noTemp: string[] | undefined;
  /** The comparison of each schema with the canonical row-level security, or its error. */
  differences: Map<string, PolicyDifference[] | Error>;
}

async function readSetup(options: ReadinessOptions): Promise<Setup> {
  const db = options.adminPool ?? options.pool;
  const logins = await readLogins(options);
  const schemas = await schemasBelow20(db, await readOnly(db, stratumSchemas));
  const instead = await insteadOfAdminRight(db, logins);
  const flag = options.controlRole === logins.app ? undefined : options.controlRole;
  const { control, member, temp, database, appWasControl } = await readOnly(db, async (client) => {
    const role = flag ?? (await findControlRole(client, logins));
    const res = await client.query<{ member: boolean | null; temp: boolean; database: string; appWasControl: boolean }>(
      `SELECT (SELECT pg_has_role(current_user, oid, 'USAGE') FROM pg_roles WHERE rolname = $1) AS member,
              has_database_privilege(current_database(), 'TEMPORARY') AS temp, current_database()::text AS database,
              EXISTS (SELECT 1 FROM pg_policies
                       WHERE policyname = 'stratum_control_plane' AND $2::name = ANY (roles)) AS "appWasControl"`,
      [role, logins.app],
    );
    return { control: role, ...res.rows[0] };
  });
  const noTemp = temp
    ? undefined
    : [
        `The login ${quoteIdent(logins.admin)} does not have the TEMPORARY privilege on the database, which the comparison of the policies needs`,
        ...(instead ?? [
          `Run as a superuser: GRANT TEMPORARY ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(logins.admin)};`,
        ]),
      ];
  const differences = new Map<string, PolicyDifference[] | Error>();
  if (temp) {
    for (const schema of schemas) {
      differences.set(
        schema,
        await policyDifferences(db, schema, control).catch((err: unknown) => new Error(message(err))),
      );
    }
  }
  // Without --admin-database-url, the login of --database-url counts as the
  // admin login only when it already has the rights of one.
  const admin = logins.adminGiven || logins.adminSuperuser || member === true;
  return { schemas, control, appWasControl, logins, admin, instead, noTemp, differences };
}

/**
 * Return the findings on the control role that concern the whole database, in
 * the order in which the operator repairs them.
 */
async function controlRoleFindings(client: pg.PoolClient, setup: Setup, flag: string | undefined): Promise<Finding[]> {
  const { control, logins } = setup;
  const findings: Finding[] = [];
  if (flag === logins.app || control === logins.app) {
    findings.push({ action: CHOOSE_CONTROL_ROLE, items: [] });
  }
  // With one URL, the login can be the admin login, which is a member.
  const revokes = logins.adminGiven ? await membershipRevokes(client, logins.app, control) : [];
  if (revokes.length > 0) {
    findings.push(
      logins.app === logins.admin
        ? { action: SEPARATE_LOGIN, items: [] }
        : { action: "The login of --database-url is a member of the control role. Run as a superuser:", items: revokes },
    );
  }
  const blockers = control === logins.app ? [] : await controlRoleBlockers(client, control);
  return [...findings, ...blockers.map((b) => ({ action: `Run as a superuser first: ${b}`, items: [] }))];
}

/** Run the 12 readiness checks, in the order of the table in the docs. */
export async function readinessChecks(options: ReadinessOptions): Promise<ReadinessResult[]> {
  const db = options.adminPool ?? options.pool;
  const setup = await readSetup(options).catch((err: unknown) => new Error(message(err)));

  /** Run a check that needs the setup. */
  const withSetup = (label: string, run: (s: Setup) => Promise<ReadinessResult>): Promise<ReadinessResult> =>
    guarded(label, () => {
      if (setup instanceof Error) throw setup;
      return run(setup);
    });
  const needsLogin = (label: string, run: (s: Setup) => Promise<ReadinessResult>) =>
    withSetup(label, (s) => {
      if (!s.admin) throw new Error("The login of --database-url is not a member of the control role");
      return run(s);
    });
  const perSchema = (label: string, pass: string, check: (c: pg.PoolClient, s: string) => Promise<Finding[]>) =>
    withSetup(label, (s) => inEachSchema(db, label, pass, s.schemas, check));
  const items = (action: string, schema: string, found: string[]): Finding[] =>
    found.length === 0 ? [] : [{ action, items: found.map((f) => `schema ${quoteIdent(schema)}: ${f}`) }];
  /** Run a check that needs the comparison of the policies. */
  const needsComparison = (label: string, run: (s: Setup) => Promise<ReadinessResult>) =>
    withSetup(label, async (s) =>
      s.noTemp === undefined ? run(s) : { status: "fail", label, summary: "Could not run", details: s.noTemp },
    );
  const differencesOf = (s: Setup, schema: string): PolicyDifference[] => {
    const found = s.differences.get(schema);
    if (found === undefined || found instanceof Error) throw found ?? new Error("the policies were not compared");
    return found;
  };

  const apply = (s: Setup, schema: string): string => {
    const { app, admin, adminGiven, adminSuperuser } = s.logins;
    if (s.control === app) return CHOOSE_CONTROL_ROLE;
    const flags = [];
    if (adminGiven && !adminSuperuser && s.instead === undefined && PLAIN_NAME.test(admin)) flags.push(` --admin-role ${admin}`);
    // Take back the rights that the application login got as the control role.
    if (s.appWasControl && app !== admin && PLAIN_NAME.test(app)) flags.push(` --app-role ${app}`);
    return applyAction(schema, s.control, flags.join(""));
  };

  /**
   * Run a check that counts rows of `table`. Zero rows prove nothing when the
   * login does not see every row, so the row-level security of the table must
   * be the canonical one and must hide nothing from the login.
   */
  const perSchemaRows = (
    label: string,
    pass: string,
    table: string,
    check: (c: pg.PoolClient, s: string) => Promise<Finding[]>,
  ) =>
    needsComparison(label, (s) =>
      inEachSchema(db, label, pass, s.schemas, async (client, schema) => {
        const found = differencesOf(s, schema).filter((d) => d.table === table);
        if (found.some((d) => d.kind !== "unknown policy")) return items(REPAIR_CONTROL_ROLE, schema, [table]);
        if (await readsEveryRow(client, schema, table)) return check(client, schema);
        if (s.admin && found.length > 0) return items(apply(s, schema), schema, found.map((d) => d.message));
        throw new Error(`row-level security hides rows of ${table} from this login`);
      }),
    );

  return [
    await perSchema("Migrations", "All 1.x migrations are applied", migrationFindings),
    await needsLogin("Admin login", (s) => adminLoginCheck(db, s.control, s.instead)),
    await needsLogin("Owner", (s) =>
      perSchema("Owner", "The admin login owns the Stratum tables and functions", async (client, schema) => {
        const statements = await ownerStatements(client, schema);
        if (statements.length === 0) return [];
        if (s.instead === undefined) return [{ action: "Run as a superuser:", items: statements }];
        const [action, ...lines] = s.instead;
        const count = `schema ${quoteIdent(schema)}: ${statements.length} Stratum object(s) with another owner`;
        return [{ action, items: [...lines, count] }];
      }),
    ),
    await perSchema("Integrity", "No object that Stratum did not create", async (client, schema) =>
      items(
        "Remove each object, or restore the Stratum function from the migrations:",
        schema,
        await integrityProblems(client, schema),
      ),
    ),
    await needsComparison("Control role", async (s) =>
      inEachSchema(
        db,
        "Control role",
        "Applied",
        s.schemas,
        async (client, schema) => {
          const found = differencesOf(s, schema).filter((d) => d.kind !== "unknown policy");
          const lost = found.filter((d) => d.kind === "table missing");
          if (lost.length > 0) {
            return items(
              'Do the actions of the check "Migrations", then run this command again. A table is missing:',
              schema,
              lost.map((d) => d.table),
            );
          }
          const tables = [...new Set(found.map((d) => d.table))].sort();
          return items(apply(s, schema), schema, [
            ...(tables.length > 0 ? [tables.join(", ")] : []),
            ...(await controlRoleProblems(client, schema, s.control)),
          ]);
        },
        await readOnly(db, (client) => controlRoleFindings(client, s, options.controlRole)),
      ),
    ),
    await perSchemaRows("Legacy switch", "Off", "stratum_security", async (client, schema) =>
      (await legacySwitchOn(client, schema)) ? [{ action: lockAction(schema), items: [] }] : [],
    ),
    await needsComparison("Policies", async (s) => {
      const found = await readOnly(db, async (client) =>
        legacyBypassReferences(client, await stratumSchemas(client)),
      );
      const details =
        found.length === 0
          ? []
          : ["Change or drop each one, so that it does not read app.bypass_rls or call stratum_legacy_bypass():", ...found];
      let count = found.length;
      for (const schema of s.schemas) {
        const changed = changedLegacyPolicies(schema, differencesOf(s, schema));
        if (changed.length > 0) details.push(apply(s, schema), ...changed);
        count += changed.length;
      }
      const label = "Policies";
      if (count === 0) return { status: "pass", label, summary: "No policy or function uses the legacy path" };
      return { status: "fail", label, summary: `${count} object(s) use the legacy path`, details };
    }),
    await perSchemaRows("Legacy key hashes", "No active API key needs rotation", "api_keys", async (client, schema) => {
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
    await perSchemaRows("Webhooks", "No webhook subscribes to tenant.purged", "webhooks", async (client, schema) => {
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
