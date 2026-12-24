/**
 * The preconditions of the 2.0 migration: the table "Preconditions" of the 2.0
 * schema spec, with the conditions of `stratum doctor --target 2.0` of 1.11.
 */
import type pg from "pg";
import { MIGRATIONS_1X, RENAMED_MIGRATION_NAMES } from "./migration-names.js";
import { ROLE_NAME, STRATUM_CONTROL_ROLE } from "./migration-sql.js";
import { PINNED_SEARCH_PATH, quoteIdentifier } from "./pinned-query.js";
import {
  ancestryLtreeDependents,
  controlRoleBlockers,
  controlRoleProblems,
  integrityProblems,
  legacyBypassReferences,
  legacySwitchOn,
  missingObjects,
  ownerStatements,
  readsEveryRow,
  stratumSchemas,
} from "./readiness.js";
import { policies1x, RLS_TABLES_1X } from "./schema-1x.js";
import { comparePolicies, type PolicyDifference } from "./stratum-policies.js";

/** The start of the message of each refusal of the 2.0 migration. */
export const REFUSED_20 = "[stratum] The 2.0 migration changed nothing:";

/** The 2.0 CLI cannot change a 1.x schema, so each command names the 1.11 release. */
const CLI_1X = "npx @stratum-hq/cli@0.12";

const PGLITE_GUIDE = "https://docs.stratum-hq.org/guides/v2-migration/#pglite";

/** The form of the names of the 1.x migrations. A name of another form is from the application. */
const MIGRATION_1X_NAME = /^0\d{2}_/;

/** A failed precondition: what the operator does, and what the action concerns. */
interface Failure {
  check: string;
  action: string;
  items?: string[];
}

function refusal(text: string): Error {
  return new Error(`${REFUSED_20} ${text}\nWith PGlite, see ${PGLITE_GUIDE}`);
}

/**
 * Refuse a server below PostgreSQL 16, for a new database too.
 *
 * @throws When the server is older.
 */
export async function assertServerVersion(client: pg.ClientBase): Promise<void> {
  const { rows } = await client.query<{ num: number }>(
    "SELECT pg_catalog.current_setting('server_version_num')::pg_catalog.int4 AS num",
  );
  const { num } = rows[0];
  if (num >= 160000) return;
  throw refusal(
    `the server is PostgreSQL ${Math.floor(num / 10000)}.${num % 10000}. ` +
      "Upgrade the server to PostgreSQL 16 or later.",
  );
}

/**
 * Run `check` after a savepoint and roll back to it, so that a check leaves no
 * change and a failed query does not end the transaction.
 */
async function discarded<T>(client: pg.ClientBase, check: () => Promise<T>): Promise<T> {
  await client.query("SAVEPOINT stratum_precondition");
  try {
    return await check();
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT stratum_precondition");
    await client.query("RELEASE SAVEPOINT stratum_precondition");
  }
}

/** Stop on a 1.x migration that is missing, on an unknown one, or on a lost object. */
async function assertMigrations(client: pg.ClientBase, schema: string): Promise<void> {
  const table = `${quoteIdentifier(schema)}._migrations`;
  const exists = await client.query<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [table]);
  if (!exists.rows[0]?.found) {
    throw refusal(`The table tenants exists, but Stratum did not create it (schema "${schema}").`);
  }
  const { rows } = await client.query<{ name: string }>(`SELECT name FROM ${table}`);
  const recorded = new Set(rows.map((r) => r.name));

  const missing = MIGRATIONS_1X.filter((name) => !recorded.has(name));
  if (missing.length > 0) {
    throw refusal(
      `schema "${schema}" does not have the 1.x migrations ${missing.join(", ")}. ` +
        "Upgrade to the last 1.11 release of @stratum-hq/lib and migrate, then upgrade to 2.0.",
    );
  }
  const unknown = [...recorded]
    .filter((n) => MIGRATION_1X_NAME.test(n) && !MIGRATIONS_1X.includes(n) && !RENAMED_MIGRATION_NAMES.includes(n))
    .sort();
  if (unknown.length > 0) {
    throw refusal(
      `schema "${schema}" has the migrations ${unknown.join(", ")}, which this release does not know. ` +
        "Use a newer 2.x release.",
    );
  }
  const lost = await missingObjects(client, schema);
  if (lost.length > 0) {
    throw refusal(
      `schema "${schema}" does not have ${lost.join(", ")}. A recorded migration does not create an object again, ` +
        "so restore each one from a backup.",
    );
  }
}

interface Logins {
  me: string;
  superuser: boolean;
  /** The control role of the database, or the one that `db roles` is to create. */
  control: string;
  controlExists: boolean;
}

/**
 * Stop when the login cannot act as the control role. Without the role, the
 * control role check reports how to create it.
 *
 * The control role is the role that most policies name, so that one changed
 * policy does not decide it.
 */
async function assertLogin(client: pg.ClientBase, controlRole: string | undefined): Promise<Logins> {
  const named = await client.query<{ role: string }>(
    `SELECT r::text AS role FROM pg_policies p, unnest(p.roles) r
      WHERE p.policyname = 'stratum_control_plane' AND r::text ~ $1 AND r <> 'public' AND r <> current_user
      GROUP BY r ORDER BY count(*) DESC, r LIMIT 1`,
    [ROLE_NAME.source],
  );
  const setting = await client.query<{ role: string | null }>(
    "SELECT NULLIF(current_setting('stratum.control_role', true), '') AS role",
  );
  const control = named.rows[0]?.role ?? controlRole ?? setting.rows[0].role ?? STRATUM_CONTROL_ROLE;
  const res = await client.query<{ me: string; superuser: boolean; exists: boolean; member: boolean | null }>(
    `SELECT current_user::text AS me, r.rolsuper AS superuser,
            EXISTS (SELECT 1 FROM pg_roles c WHERE c.rolname = $1) AS exists,
            (SELECT pg_has_role(r.oid, c.oid, 'USAGE') FROM pg_roles c WHERE c.rolname = $1) AS member
       FROM pg_roles r WHERE r.rolname = current_user`,
    [control],
  );
  const { me, superuser, exists, member } = res.rows[0];
  if (exists && !superuser && !member) {
    throw refusal(
      `the login ${quoteIdentifier(me)} is not a member of the control role ${quoteIdentifier(control)}. ` +
        "Run migrate() on the admin login. When this login is the admin login, and not the login of the " +
        `application, run as a superuser: GRANT ${quoteIdentifier(control)} TO ${quoteIdentifier(me)} ` +
        "WITH INHERIT TRUE, SET TRUE;",
    );
  }
  return { me, superuser, control, controlExists: exists };
}

async function ownerFailures(client: pg.ClientBase, schema: string): Promise<Failure[]> {
  const statements = await ownerStatements(client, schema);
  if (statements.length === 0) return [];
  return [
    {
      check: "Owner",
      action:
        "Run migrate() on the admin login that owns the Stratum objects. When this login is the admin login, " +
        "and not the login of the application, run as a superuser:",
      items: statements,
    },
  ];
}

/** The command or statement that applies the control role to `schema`. */
function applyCommand(schema: string, { me, superuser, control }: Logins): Failure {
  if (!ROLE_NAME.test(schema)) {
    const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;
    return {
      check: "Control role",
      action: "Run as a superuser:",
      items: [`SELECT ${quoteIdentifier(schema)}.stratum_apply_control_role(${literal(control)}, ${literal(schema)});`],
    };
  }
  const admin = !superuser && ROLE_NAME.test(me) && me !== control ? ` --admin-role ${me}` : "";
  return {
    check: "Control role",
    action:
      "Run with DATABASE_URL set to the URL of a superuser" +
      (admin ? ". --admin-role names the login of this migrate() call, which must not be the application login:" : ":"),
    items: [`${CLI_1X} db roles --apply --schema ${schema} --control-role ${control}${admin}`],
  };
}

function lockCommand(schema: string): Failure {
  if (!ROLE_NAME.test(schema)) {
    return {
      check: "Legacy switch",
      action: "Run as a member of the control role:",
      items: [`UPDATE ${quoteIdentifier(schema)}.stratum_security SET legacy_guc_bypass = false, updated_at = now();`],
    };
  }
  return {
    check: "Legacy switch",
    action:
      "Run with DATABASE_ADMIN_URL set to the URL of the admin login, and with DATABASE_URL unset " +
      "or set to the URL of the application login:",
    items: [`${CLI_1X} db lock --schema ${schema}`],
  };
}

/** Return the differences from the 1.11 row-level security, without the policies of the application. */
async function policyProblems(client: pg.ClientBase, schema: string, control: string): Promise<PolicyDifference[]> {
  const found = await comparePolicies(client, schema, control, { tables: RLS_TABLES_1X, policies: policies1x() }, true);
  return found.filter((d) => d.kind !== "unknown policy");
}

async function controlRoleFailures(client: pg.ClientBase, schema: string, logins: Logins): Promise<Failure[]> {
  const blockers = await controlRoleBlockers(client, logins.control);
  const failures: Failure[] =
    blockers.length === 0
      ? []
      : [{ check: "Control role", action: "Run as a superuser first:", items: blockers }];

  const privilege = await client.query<{ temp: boolean; database: string }>(
    `SELECT has_database_privilege(current_database(), 'TEMPORARY') AS temp, current_database()::text AS database`,
  );
  if (!privilege.rows[0].temp) {
    const { database } = privilege.rows[0];
    failures.push({
      check: "Control role",
      action: "The comparison of the policies needs the TEMPORARY privilege. Run as a superuser:",
      items: [`GRANT TEMPORARY ON DATABASE ${quoteIdentifier(database)} TO ${quoteIdentifier(logins.me)};`],
    });
    return failures;
  }
  const tables = [...new Set((await policyProblems(client, schema, logins.control)).map((d) => d.table))].sort();
  const problems = await controlRoleProblems(client, schema, logins.control);
  if (tables.length > 0) problems.unshift(`row-level security differs: ${tables.join(", ")}`);
  if (problems.length > 0) {
    const apply = applyCommand(schema, logins);
    failures.push({ ...apply, items: [...(apply.items ?? []), "It repairs:", ...problems.map((p) => `  ${p}`)] });
  }
  return failures;
}

async function legacySwitchFailures(client: pg.ClientBase, schema: string): Promise<Failure[]> {
  // A row that the login cannot see reads as a switch that is off.
  if (!(await readsEveryRow(client, schema, "stratum_security"))) {
    return [
      {
        check: "Legacy switch",
        action: "Row-level security hides the switch from this login. Repair the control role, then run migrate() again",
      },
    ];
  }
  return (await legacySwitchOn(client, schema)) ? [lockCommand(schema)] : [];
}

/**
 * Check that a 1.x schema can take the 2.0 migration. migrate() calls it in
 * the transaction of the migration, before its first write. It leaves no
 * change and sets the search path of the transaction back to `schema`.
 *
 * @param client - The client of the open transaction.
 * @param schema - The schema that has the table tenants, without quotes.
 * @param controlRole - MigrateOptions.controlRole, for a database that has no control role.
 * @throws When a precondition fails, with each failure and its action.
 */
export async function assertPreconditions20(
  client: pg.ClientBase,
  schema: string,
  controlRole?: string,
): Promise<void> {
  await client.query(`SET LOCAL search_path = ${PINNED_SEARCH_PATH}`);
  await assertMigrations(client, schema);
  const logins = await assertLogin(client, controlRole);

  const failures: Failure[] = [];
  const run = async (check: string, find: () => Promise<Failure[]>): Promise<void> => {
    try {
      failures.push(...(await discarded(client, find)));
    } catch (err) {
      // A check that cannot run never passes.
      failures.push({ check, action: `The check could not run: ${err instanceof Error ? err.message : String(err)}` });
    }
  };
  const named = (check: string, action: string, items: string[]): Failure[] =>
    items.length === 0 ? [] : [{ check, action, items }];

  await run("Owner", () => ownerFailures(client, schema));
  await run("Control role", () => controlRoleFailures(client, schema, logins));
  await run("Integrity", async () =>
    named(
      "Integrity",
      "Remove each object, or restore the Stratum function from the migrations of @stratum-hq/lib 1.11:",
      await integrityProblems(client, schema),
    ),
  );
  await run("Legacy switch", () => legacySwitchFailures(client, schema));
  await run("Path column", async () =>
    named(
      "Path column",
      "Change or drop each object, so that it does not use tenants.ancestry_ltree:",
      await ancestryLtreeDependents(client, schema),
    ),
  );
  await run("Policies", async () =>
    named(
      "Policies",
      "Change or drop each one, so that it does not read app.bypass_rls or call stratum_legacy_bypass():",
      // The other Stratum schemas of the database still use the legacy path.
      await legacyBypassReferences(client, await stratumSchemas(client)),
    ),
  );

  if (failures.length > 0) {
    const list = failures.map(
      ({ check, action, items = [] }) => `- ${check}: ${action}${items.map((i) => `\n    ${i}`).join("")}`,
    );
    throw refusal(`schema "${schema}" does not meet the preconditions.\n${list.join("\n")}`);
  }
  await client.query(`SET LOCAL search_path = ${quoteIdentifier(schema)}, pg_temp`);
}
