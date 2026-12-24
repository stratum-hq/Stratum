import pg from "pg";
import {
  inspectRoleModel,
  pinnedQuery,
  policyDifferences,
  schemaIntegrityProblems,
  STRATUM_TABLES as ALL_STRATUM_TABLES,
  type PolicyDifference,
  type RoleModelReport,
} from "@stratum-hq/lib";
import {
  connectDb,
  requireAdminDb,
  requireAdminConnectionString,
  controlRoleFlag,
  crossTenantRunner,
  findStratumSchema,
  getAdminConnectionString,
  getConnectionString,
  loginSchemaWarning,
  onStratumSchema,
  has1xSchema,
  SCHEMA_1X_MESSAGE,
  checkedSchemas,
  stratumSchemas,
  type CrossTenantRunner,
} from "../utils/db.js";
import { evaluatePolicies, legacyPolicyIssues, type PolicyRow } from "../utils/policy-check.js";
import { resolveControlRole } from "./db.js";
import { roleModelChecks } from "../utils/role-model.js";
import { patchedPostgresCheck } from "../utils/patched-postgres.js";
import { ownerRightsObjects } from "../utils/owner-rights.js";
import { ansi } from "../utils/log.js";

// ── ANSI Colors (none when NO_COLOR is set) ──────────────────────────
const RESET = ansi("\x1b[0m");
const BOLD = ansi("\x1b[1m");
const DIM = ansi("\x1b[2m");
const GREEN = ansi("\x1b[32m");
const RED = ansi("\x1b[31m");
const YELLOW = ansi("\x1b[33m");
const CYAN = ansi("\x1b[36m");
const WHITE = ansi("\x1b[37m");

// ── Result types ─────────────────────────────────────────────────────
type CheckStatus = "pass" | "fail" | "warn";

export interface CheckResult {
  status: CheckStatus;
  label: string;
  summary: string;
  details?: string[];
}

// ── Output helpers ───────────────────────────────────────────────────
const STATUS_ICON: Record<CheckStatus, string> = {
  pass: `${GREEN}✓${RESET}`,
  fail: `${RED}✗${RESET}`,
  warn: `${YELLOW}⚠${RESET}`,
};

function printResult(result: CheckResult): void {
  const icon = STATUS_ICON[result.status];
  const labelColor =
    result.status === "fail" ? RED : result.status === "warn" ? YELLOW : WHITE;
  const label = result.label.padEnd(30);
  console.log(`  ${icon} ${labelColor}${label}${RESET} ${DIM}${result.summary}${RESET}`);
  if (result.details && result.details.length > 0) {
    for (const detail of result.details) {
      console.log(`    ${DIM}→ ${detail}${RESET}`);
    }
  }
}

// ── Stratum core tables ──────────────────────────────────────────────
const STRATUM_TABLES = [
  "tenants",
  "config_entries",
  "permission_policies",
  "api_keys",
  "webhooks",
  "webhook_events",
  "audit_logs",
];
import { serverVersionFailure } from "../utils/server-version.js";

// Stratum accepts a tenant tree of any depth. Config resolution reads every
// ancestor, so a deep tree makes it slower: doctor warns above this depth as a
// performance hint, and never fails on depth.
const DEFAULT_DEPTH_WARNING = 20;

const CYCLE_REPAIR_DOCS =
  "https://docs.stratum-hq.org/packages/cli/#repair-a-tenant-parent-cycle";

// ── Individual checks ────────────────────────────────────────────────

async function checkConnectivity(
  pool: pg.Pool,
): Promise<CheckResult> {
  const res = await pool.query("SHOW server_version;");
  const version = res.rows[0].server_version;
  return {
    status: "pass",
    label: "Database connectivity",
    summary: `OK (PostgreSQL ${version})`,
  };
}

async function checkPatchLevel(pool: pg.Pool): Promise<CheckResult | null> {
  const res = await pool.query("SHOW server_version_num;");
  return patchedPostgresCheck(Number(res.rows[0].server_version_num));
}

async function checkSchema(pool: pg.Pool, schema: string): Promise<CheckResult> {
  const res = await pinnedQuery<{ tablename: string }>(pool, `
    SELECT tablename FROM pg_tables
    WHERE schemaname = $2
      AND tablename = ANY($1);
  `, [STRATUM_TABLES, schema]);

  const found = res.rows.map((r: { tablename: string }) => r.tablename);
  const missing = STRATUM_TABLES.filter((t) => !found.includes(t));

  if (missing.length === 0) {
    return {
      status: "pass",
      label: "Schema tables",
      summary: `${STRATUM_TABLES.length}/${STRATUM_TABLES.length} tables found`,
    };
  }

  if (found.length === 0) {
    return {
      status: "fail",
      label: "Schema tables",
      summary: "No Stratum tables found; run migrations first",
    };
  }

  return {
    status: "fail",
    label: "Schema tables",
    summary: `${found.length}/${STRATUM_TABLES.length} tables found`,
    details: missing.map((t) => `${t}: missing`),
  };
}

/**
 * The tables with a tenant_id column in the schemas of `$1`, from pg_catalog,
 * so that the rights of the login hide no table. A table outside public has
 * its schema in the name.
 */
const TENANT_TABLES = `
  SELECT n.nspname::text AS schema_name, c.relname::text AS relname, c.oid,
         c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
         CASE WHEN n.nspname = 'public' THEN c.relname::text ELSE n.nspname || '.' || c.relname END AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
   WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])`;

async function checkRLSEnabled(pool: pg.Pool, schemas: string[]): Promise<CheckResult> {
  // Check tenant-scoped tables (those with a tenant_id column) for RLS
  const res = await pinnedQuery(pool, `${TENANT_TABLES} ORDER BY table_name;`, [schemas]);

  const tables = res.rows as Array<{
    table_name: string;
    rls_enabled: boolean;
    rls_forced: boolean;
  }>;

  if (tables.length === 0) {
    return {
      status: "warn",
      label: "RLS enabled",
      summary: "No tenant-scoped tables found",
    };
  }

  const notEnabled = tables.filter((t) => !t.rls_enabled);
  const notForced = tables.filter((t) => t.rls_enabled && !t.rls_forced);
  const problems = [...notEnabled, ...notForced];

  if (problems.length === 0) {
    return {
      status: "pass",
      label: "RLS enabled",
      summary: `All ${tables.length} tenant-scoped tables have RLS enabled and forced`,
    };
  }

  const details: string[] = [];
  for (const t of notEnabled) {
    details.push(`${t.table_name}: RLS not enabled`);
  }
  for (const t of notForced) {
    details.push(`${t.table_name}: RLS enabled but not forced`);
  }

  return {
    status: "fail",
    label: "RLS enabled",
    summary: `${problems.length} table(s) missing RLS`,
    details,
  };
}

async function checkRLSPolicies(
  pool: pg.Pool,
  schemas: string[],
  controlRole: string,
  stratumSchema: string,
): Promise<CheckResult> {
  // Check that the policies on every tenant-scoped table filter by tenant.
  // A policy's name proves nothing, so its expressions are checked.
  const res = await pinnedQuery(pool, `
    SELECT
      t.table_name,
      t.schema_name,
      t.relname::text AS relname,
      COALESCE((
        SELECT json_agg(json_build_object(
          'policyname', p.policyname,
          'permissive', p.permissive,
          'cmd', p.cmd,
          'qual', p.qual,
          'with_check', p.with_check,
          'roles', p.roles
        ))
        FROM pg_policies p
        WHERE p.tablename = t.relname
          AND p.schemaname = t.schema_name
      ), '[]'::json) AS policies
    FROM (${TENANT_TABLES}) t
    ORDER BY t.table_name;
  `, [schemas]);

  // The policies of a second Stratum installation name its own functions.
  const installations = await stratumSchemas(pool);
  type Row = { table_name: string; schema_name: string; relname: string; policies: PolicyRow[] };
  const tables = (res.rows as Row[]).map((t) => {
    const own = installations.includes(t.schema_name) && ALL_STRATUM_TABLES.includes(t.relname);
    return {
      table_name: t.table_name,
      verdict: evaluatePolicies(t.policies, own ? t.schema_name : stratumSchema, controlRole),
    };
  });

  if (tables.length === 0) {
    return {
      status: "warn",
      label: "RLS policies",
      summary: "No tenant-scoped tables found",
    };
  }

  const missing = tables.filter((t) => !t.verdict.isolated);

  if (missing.length === 0) {
    return {
      status: "pass",
      label: "RLS policies",
      summary: "All tables have policies that filter by tenant",
    };
  }

  return {
    status: "fail",
    label: "RLS policies",
    summary: `${missing.length} table(s) without a policy that filters by tenant`,
    details: missing.map(
      (t) => `${t.table_name}: ${t.verdict.issue ?? "no tenant_isolation policy"}`,
    ),
  };
}

/** The integrity check of `stratum db roles` on the Stratum tables, without a change to the database. */
async function checkIntegrity(pool: pg.Pool, schema: string): Promise<CheckResult> {
  const label = "Stratum schema integrity";
  try {
    const problems = await schemaIntegrityProblems(pool, schema);
    if (problems.length === 0) {
      return { status: "pass", label, summary: "Only objects of the Stratum migrations on the Stratum tables" };
    }
    return {
      status: "fail",
      label,
      summary: `${problems.length} object(s) that the Stratum migrations did not create`,
      details: [
        ...problems,
        "See https://docs.stratum-hq.org/guides/hardening-roles/#the-integrity-check",
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "fail", label, summary: "Could not check the Stratum schema", details: [msg] };
  }
}

/**
 * The checks that `doctor` and `health` share: row-level security and policies
 * of the tables in `schemas`, the Stratum policies and schema, and the role
 * model. Without `adminPool`, the login of --database-url reads the catalog,
 * and a comparison that it cannot run is a warning.
 */
export async function setupChecks(options: {
  pool: pg.Pool;
  adminPool: pg.Pool | undefined;
  flags: Record<string, string | boolean>;
  controlRole: string | undefined;
  stratumSchema: string | null;
  schemas: string[];
}): Promise<CheckResult[]> {
  const { pool, adminPool, flags, controlRole, stratumSchema, schemas } = options;
  const schema = stratumSchema ?? "public";
  const catalog = adminPool ?? pool;
  const control = await resolveControlRole(catalog, controlRole, schema);
  const results = [
    await checkRLSEnabled(pool, schemas),
    await checkRLSPolicies(pool, schemas, control, schema),
    await checkLegacyPolicies(pool),
  ];
  for (const result of [await checkStratumPolicies(catalog, schema, control), await checkIntegrity(catalog, schema)]) {
    const notRun = !adminPool && result.summary.startsWith("Could not");
    results.push(notRun ? { ...result, status: "warn" } : result);
  }

  const appOnSchema = await onStratumSchema(pool, getConnectionString(flags), stratumSchema);
  const adminOnSchema = adminPool
    ? await onStratumSchema(adminPool, getAdminConnectionString(flags) as string, stratumSchema)
    : undefined;
  try {
    results.push(...(await checkRoleModel(pool, appOnSchema, adminOnSchema, controlRole)));
    const objects = await ownerRightsObjects(catalog, appOnSchema, control, schema, schemas);
    if (objects.length > 0) {
      results.push({
        status: "warn",
        label: "Owner rights",
        summary: `${objects.length} object(s) run with the rights of a superuser, a BYPASSRLS role or a control-role member`,
        details: objects,
      });
    }
  } finally {
    if (appOnSchema !== pool) await appOnSchema.end();
    if (adminOnSchema !== adminPool) await adminOnSchema?.end();
  }
  return results;
}

/** The number of active API keys with a legacy hash. It prints no key ID or name. */
async function checkLegacyKeyHashes(pool: pg.PoolClient, schema: string): Promise<CheckResult> {
  const res = await pool.query(`
    SELECT count(*)::int AS n
    FROM ${schema}.api_keys
    WHERE hash_version = 1
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > NOW());
  `);
  const count = Number(res.rows[0]?.n ?? 0);
  const label = "Legacy API key hashes";
  if (count === 0) return { status: "pass", label, summary: "No active key has a legacy hash" };
  return {
    status: "warn",
    label,
    summary: `${count} active key(s) with a legacy hash`,
    details: [
      "While STRATUM_API_KEY_HMAC_SECRET is set, such a key authenticates only with allowLegacyKeyHashes: true",
      "See https://docs.stratum-hq.org/guides/hardening-roles/#api-key-hashes",
    ],
  };
}

/**
 * The role model of @stratum-hq/lib: whether the control role is applied,
 * whether the login of --database-url is limited to the application's share,
 * and whether the admin login can act as the control plane. An admin login
 * that cannot is a failure: no cross-tenant work of the library runs on it.
 */
async function checkRoleModel(
  loginPool: pg.Pool,
  pool: pg.Pool,
  adminPool: pg.Pool | undefined,
  controlRole: string | undefined,
): Promise<CheckResult[]> {
  try {
    const checks = roleModelChecks(await inspectApplication(loginPool, pool, adminPool, controlRole));
    return checks.map((c) => (c.label === "Admin role" && c.status === "warn" ? { ...c, status: "fail" } : c));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return [{ status: "fail", label: "Control role", summary: "Could not check the role model", details: [msg] }];
  }
}

/**
 * The inspectRoleModel() report of the application connection. A `role` setting
 * makes the statements run as another role than the login that opened the
 * session, which can take its own rights again. The report then has the
 * problems of both. `loginPool` has the settings of --database-url, which a new
 * pool of `pool` can replace.
 */
async function inspectApplication(
  loginPool: pg.Pool,
  pool: pg.Pool,
  adminPool: pg.Pool | undefined,
  controlRole: string | undefined,
): Promise<RoleModelReport> {
  const options = { appPool: pool, adminPool, controlRole };
  const { rows } = await pinnedQuery<{ login: string; role: string }>(
    loginPool,
    "SELECT session_user::text AS login, current_user::text AS role",
  );
  const { login, role } = rows[0];
  if (login === role) return inspectRoleModel(options);
  const ofLogin = await inspectRoleModel({ ...options, appRole: login });
  const ofRole = await inspectRoleModel({ ...options, appRole: role });
  return { ...ofRole, appIssues: [...(ofLogin.appIssues ?? []), ...(ofRole.appIssues ?? [])] };
}

/**
 * Return one reason for each policy that is not from Stratum, is permissive,
 * applies to a role other than the control role and does not filter by tenant.
 */
async function openPolicies(
  pool: pg.Pool,
  schema: string,
  controlRole: string,
  differences: PolicyDifference[],
): Promise<string[]> {
  const unknown = differences.filter((d) => d.kind === "unknown policy");
  if (unknown.length === 0) return [];
  const res = await pinnedQuery<PolicyRow & { tablename: string; roles: string[] }>(
    pool,
    `SELECT tablename::text AS tablename, policyname::text AS policyname, permissive, cmd, qual, with_check,
            roles::text[] AS roles
       FROM pg_policies WHERE schemaname = $1 AND tablename = ANY($2)`,
    [schema, unknown.map((d) => d.table)],
  );
  return res.rows
    .filter(
      (p) =>
        unknown.some((d) => d.table === p.tablename && d.policy === p.policyname) &&
        p.permissive === "PERMISSIVE" &&
        p.roles.some((r) => r !== controlRole) &&
        !evaluatePolicies([p], schema, controlRole).isolated,
    )
    .map((p) => `${p.tablename}: policy ${p.policyname} is permissive and does not filter by tenant`);
}

/**
 * Compares the row-level security of the Stratum tables with the canonical
 * set of @stratum-hq/lib: RLS enabled and forced, and the Stratum policies
 * with their expressions. A difference is a failure, and so is a comparison
 * that does not run. A policy that is not from Stratum is a warning, unless
 * openPolicies() names it. `stratum db roles --apply` restores the set.
 */
async function checkStratumPolicies(adminPool: pg.Pool, schema: string, controlRole: string): Promise<CheckResult> {
  const label = "Stratum policies";
  try {
    const differences = await policyDifferences(adminPool, schema, controlRole);
    if (differences.length === 0) {
      return { status: "pass", label, summary: "RLS and policies match the Stratum policies" };
    }
    const open = await openPolicies(adminPool, schema, controlRole, differences);
    return {
      status: open.length === 0 && differences.every((d) => d.kind === "unknown policy") ? "warn" : "fail",
      label,
      summary: `${differences.length} difference(s) from the Stratum policies`,
      details: [
        ...differences.map((d) => d.message),
        ...open,
        "Fix: stratum db roles --apply (as a superuser) re-creates every Stratum policy and forces RLS",
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "fail", label, summary: "Could not compare the Stratum policies", details: [msg] };
  }
}

/**
 * Policies, in any schema, that read the legacy setting of 1.x or call its
 * function. Any session can set the setting, so doctor fails and changes
 * nothing.
 */
async function checkLegacyPolicies(pool: pg.Pool): Promise<CheckResult> {
  const label = "Legacy setting policies";
  const res = await pinnedQuery<{ table_name: string; policies: PolicyRow[] }>(pool, `
    SELECT schemaname || '.' || tablename AS table_name,
           json_agg(json_build_object(
             'policyname', policyname, 'permissive', permissive, 'cmd', cmd,
             'qual', qual, 'with_check', with_check, 'roles', roles
           )) AS policies
      FROM pg_policies
     GROUP BY schemaname, tablename
     ORDER BY schemaname, tablename;
  `);
  const details = res.rows.flatMap((t) => legacyPolicyIssues(t.policies).map((i) => `${t.table_name}: ${i}`));
  if (details.length === 0) {
    return { status: "pass", label, summary: "No policy reads the legacy setting of 1.x" };
  }
  return {
    status: "fail",
    label,
    summary: `${details.length} policy(ies) use the legacy path of 1.x`,
    details: [...details, "Fix: correct or drop each policy by hand; Stratum does not change it"],
  };
}

/** Runs a data check across tenants; a failure becomes a warning that says why. */
async function dataCheck(
  run: CrossTenantRunner | Error,
  label: string,
  what: string,
  check: (client: pg.PoolClient, schema: string) => Promise<CheckResult>,
): Promise<CheckResult> {
  try {
    if (run instanceof Error) throw run;
    return await run(check);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "warn", label, summary: `Could not query ${what}`, details: [msg] };
  }
}

async function checkMissingIndexes(pool: pg.Pool, schemas: string[]): Promise<CheckResult> {
  const res = await pinnedQuery(pool, `
    SELECT t.table_name
    FROM (${TENANT_TABLES}) t
    WHERE NOT EXISTS (
      SELECT 1
      FROM pg_indexes i
      WHERE i.schemaname = t.schema_name
        AND i.tablename = t.relname
        AND i.indexdef LIKE '%tenant_id%'
    )
    ORDER BY t.table_name;
  `, [schemas]);

  const tables = res.rows as Array<{ table_name: string }>;

  if (tables.length === 0) {
    return {
      status: "pass",
      label: "Missing indexes",
      summary: "All tenant_id columns are indexed",
    };
  }

  return {
    status: "warn",
    label: "Missing indexes",
    summary: `${tables.length} table(s) missing index on tenant_id`,
    details: tables.map((t) => `${t.table_name}: no index on tenant_id`),
  };
}

async function checkOrphanedTenants(pool: pg.PoolClient, schema: string): Promise<CheckResult> {
  const res = await pool.query(`
    SELECT t.id, t.name, t.parent_id
    FROM ${schema}.tenants t
    WHERE t.parent_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ${schema}.tenants p
        WHERE p.id = t.parent_id
          AND p.status = 'active'
      );
  `);

  const orphans = res.rows as Array<{ id: string; name: string; parent_id: string }>;

  if (orphans.length === 0) {
    return {
      status: "pass",
      label: "Orphaned tenants",
      summary: "None found",
    };
  }

  return {
    status: "warn",
    label: "Orphaned tenants",
    summary: `${orphans.length} tenant(s) with missing or archived parent`,
    details: orphans.slice(0, 10).map(
      (o) => `${o.name} (${o.id.slice(0, 8)}...) → parent ${o.parent_id.slice(0, 8)}...`,
    ),
  };
}

async function checkParentCycles(pool: pg.PoolClient, schema: string): Promise<CheckResult> {
  // Walk up from each tenant and keep the ids already seen, so the walk ends
  // on a loop. A tenant is on a cycle when its walk comes back to it. Each
  // cycle is reported once: from the member with the lowest id.
  const res = await pool.query(`
    WITH RECURSIVE up(start_id, id, parent_id, seen) AS (
      SELECT t.id, t.id, t.parent_id, ARRAY[t.id]
      FROM ${schema}.tenants t
      WHERE t.parent_id IS NOT NULL
      UNION ALL
      SELECT up.start_id, p.id, p.parent_id, up.seen || p.id
      FROM up
      JOIN ${schema}.tenants p ON p.id = up.parent_id
      WHERE p.id <> ALL (up.seen)
    )
    SELECT (
      SELECT json_agg(json_build_object('id', t.id, 'name', t.name) ORDER BY m.ord)
      FROM unnest(up.seen) WITH ORDINALITY AS m(id, ord)
      JOIN ${schema}.tenants t ON t.id = m.id
    ) AS members
    FROM up
    WHERE up.parent_id = up.start_id
      AND up.start_id <= ALL (up.seen)
    ORDER BY up.start_id;
  `);

  const cycles = res.rows as Array<{ members: Array<{ id: string; name: string }> }>;

  if (cycles.length === 0) {
    return {
      status: "pass",
      label: "Tenant parent cycles",
      summary: "None found",
    };
  }

  const details = cycles.slice(0, 10).map(({ members }) => {
    const names = members.map((m) => `${m.name} (${m.id.slice(0, 8)}...)`);
    return `Cycle: ${[...names, names[0]].join(" → ")}`;
  });
  // moveTenant is not a safe fix: it derives new paths from the stored
  // ancestry_path of the moved tenant, which a cycle can make wrong.
  details.push(
    "Fix: set parent_id of one tenant in each cycle to a tenant outside the cycle, or to NULL",
    `Then, in the same transaction, recompute ancestry_path and depth: ${CYCLE_REPAIR_DOCS}`,
  );

  return {
    status: "fail",
    label: "Tenant parent cycles",
    summary: `${cycles.length} cycle(s) in the tenant parent chain`,
    details,
  };
}

async function checkStaleApiKeys(pool: pg.PoolClient, schema: string): Promise<CheckResult> {
  const res = await pool.query(`
    SELECT id, name, key_prefix, last_used_at
    FROM ${schema}.api_keys
    WHERE revoked_at IS NULL
      AND last_used_at IS NOT NULL
      AND last_used_at < NOW() - INTERVAL '90 days';
  `);

  const stale = res.rows as Array<{
    id: string;
    name: string | null;
    key_prefix: string | null;
    last_used_at: Date;
  }>;

  if (stale.length === 0) {
    return {
      status: "pass",
      label: "Stale API keys",
      summary: "No keys unused for 90+ days",
    };
  }

  return {
    status: "warn",
    label: "Stale API keys",
    summary: `${stale.length} key(s) unused for 90+ days`,
    details: stale.slice(0, 10).map((k) => {
      const label = k.name || k.key_prefix || k.id.slice(0, 8);
      const days = Math.floor(
        (Date.now() - new Date(k.last_used_at).getTime()) / (1000 * 60 * 60 * 24),
      );
      return `${label}: last used ${days} days ago`;
    }),
  };
}

async function checkExpiredApiKeys(pool: pg.PoolClient, schema: string): Promise<CheckResult> {
  const res = await pool.query(`
    SELECT id, name, key_prefix, expires_at
    FROM ${schema}.api_keys
    WHERE revoked_at IS NULL
      AND expires_at IS NOT NULL
      AND expires_at < NOW();
  `);

  const expired = res.rows as Array<{
    id: string;
    name: string | null;
    key_prefix: string | null;
    expires_at: Date;
  }>;

  if (expired.length === 0) {
    return {
      status: "pass",
      label: "Expired API keys",
      summary: "No expired unrevoked keys",
    };
  }

  return {
    status: "warn",
    label: "Expired API keys",
    summary: `${expired.length} expired key(s) not yet revoked`,
    details: expired.slice(0, 10).map((k) => {
      const label = k.name || k.key_prefix || k.id.slice(0, 8);
      return `${label}: expired ${new Date(k.expires_at).toISOString().slice(0, 10)}`;
    }),
  };
}

/**
 * Checks STRATUM_ENCRYPTION_KEY and STRATUM_HKDF_SALT against the rules that
 * @stratum-hq/lib applies when it loads. Outside development and test (an
 * unset NODE_ENV counts as development), lib refuses to start when a rule is
 * broken, so the check fails. In development and test it warns.
 */
function checkEncryptionKey(): CheckResult {
  const nodeEnv = process.env.NODE_ENV || "development";
  const strict = nodeEnv !== "development" && nodeEnv !== "test";
  const key = process.env.STRATUM_ENCRYPTION_KEY;
  const salt = process.env.STRATUM_HKDF_SALT;
  const issues: string[] = [];
  if (!key) {
    issues.push("STRATUM_ENCRYPTION_KEY must be set");
  } else if (key === "stratum-dev-key") {
    issues.push("STRATUM_ENCRYPTION_KEY is the built-in development key");
  } else if (Buffer.byteLength(key, "utf8") < 32) {
    issues.push("STRATUM_ENCRYPTION_KEY must be at least 32 bytes");
  }
  if (!salt) {
    issues.push("STRATUM_HKDF_SALT must be set");
  } else if (!/^(?:[0-9a-fA-F]{2})+$/.test(salt)) {
    issues.push("STRATUM_HKDF_SALT must be a non-empty, even-length hex string");
  } else if (Buffer.from(salt, "hex").equals(Buffer.from("stratum-non-production-hkdf-salt-v1", "utf8"))) {
    issues.push("STRATUM_HKDF_SALT is the built-in development salt");
  }
  if (issues.length === 0) {
    return { status: "pass", label: "Encryption key", summary: "Configured" };
  }
  if (strict) {
    return {
      status: "fail",
      label: "Encryption key",
      summary: `Stratum refuses to start in ${nodeEnv}`,
      details: issues,
    };
  }
  return {
    status: "warn",
    label: "Encryption key",
    summary: "Not valid outside development and test",
    details: [
      ...issues,
      ...(key ? [] : ["Sensitive config values are encrypted with the built-in development key"]),
    ],
  };
}

interface DepthWarning {
  threshold: number;
  issue?: string;
}

/**
 * Returns the depth above which doctor warns, from the --depth-warning flag,
 * then STRATUM_DOCTOR_DEPTH_WARNING, then the default.
 * An invalid value gives the default and an issue to report.
 */
function resolveDepthWarning(flags: Record<string, string | boolean>): DepthWarning {
  const fromFlag = flags["depth-warning"] !== undefined;
  const raw = fromFlag ? flags["depth-warning"] : process.env.STRATUM_DOCTOR_DEPTH_WARNING;
  if (raw === undefined || raw === "") {
    return { threshold: DEFAULT_DEPTH_WARNING };
  }
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw)) {
    return { threshold: Number(raw) };
  }
  const source = fromFlag ? "--depth-warning" : "STRATUM_DOCTOR_DEPTH_WARNING";
  return {
    threshold: DEFAULT_DEPTH_WARNING,
    issue: `${source} must be a positive integer; using ${DEFAULT_DEPTH_WARNING}`,
  };
}

async function checkTreeDepth(
  pool: pg.PoolClient,
  schema: string,
  { threshold, issue }: DepthWarning,
): Promise<CheckResult> {
  const res = await pool.query(`
    SELECT COALESCE(MAX(depth), 0) AS max_depth
    FROM ${schema}.tenants
    WHERE status = 'active';
  `);

  const maxDepth = parseInt(res.rows[0].max_depth, 10);
  const summary = `Max depth: ${maxDepth} (warning threshold: ${threshold})`;
  const details: string[] = issue ? [issue] : [];

  if (maxDepth > threshold) {
    const overRes = await pool.query(
      `SELECT id, name, depth FROM ${schema}.tenants WHERE depth > $1 AND status = 'active' ORDER BY depth DESC LIMIT 5;`,
      [threshold],
    );
    const over = overRes.rows as Array<{ id: string; name: string; depth: number }>;
    details.push(
      ...over.map((t) => `${t.name} (${t.id.slice(0, 8)}...): depth ${t.depth}`),
      "Advisory: Stratum accepts this depth, but config resolution reads every ancestor",
    );
    return { status: "warn", label: "Tree depth", summary, details };
  }

  if (issue) {
    return { status: "warn", label: "Tree depth", summary, details };
  }

  return { status: "pass", label: "Tree depth", summary };
}

/** The values that --target accepts. */
const TARGETS = ["2.0"];

/**
 * Return the value of --target, or undefined without the flag. An unknown
 * value ends the process with exit code 2.
 */
function targetFlag(flags: Record<string, string | boolean>): string | undefined {
  const value = flags["target"];
  if (value === undefined) return undefined;
  if (typeof value === "string" && TARGETS.includes(value)) return value;
  const given = typeof value === "string" ? `Unknown target "${value}"` : "--target needs a value";
  console.error(`${given}. Valid values: ${TARGETS.join(", ")}`);
  process.exit(2);
}

// ── Main doctor command ──────────────────────────────────────────────

export async function doctor(flags: Record<string, string | boolean>): Promise<void> {
  if (targetFlag(flags) !== undefined) {
    console.error(SCHEMA_1X_MESSAGE);
    process.exit(1);
  }
  const separator = `${DIM}${"═".repeat(42)}${RESET}`;

  console.log();
  console.log(`  ${BOLD}${CYAN}Stratum Doctor${RESET}`);
  console.log(`  ${separator}`);
  console.log();

  const controlRole = controlRoleFlag(flags);

  /** Print `result` as the only result, and exit with code 1. */
  const stopAt = (result: CheckResult): never => {
    printResult(result);
    console.log();
    console.log(`  ${separator}`);
    console.log(`  ${RED}${BOLD}0 passed, 1 failed, 0 warnings${RESET}`);
    console.log();
    process.exit(1);
  };

  // 1. Attempt database connection
  const connectionFailed = (err: unknown): never => {
    const msg = err instanceof Error ? err.message : String(err);
    return stopAt({
      status: "fail",
      label: "Database connectivity",
      summary: `Connection failed: ${msg}`,
    });
  };
  const pool = await connectDb(flags).catch(connectionFailed);
  let adminPool: pg.Pool;
  try {
    // The checks below read the 2.x schema. Each login can see a 1.x schema,
    // so its user gets the upgrade command also without an admin login.
    if (await has1xSchema(pool)) {
      console.error(SCHEMA_1X_MESSAGE);
      process.exit(1);
    }
    // The checks below use what an older server does not have.
    const version = await pool.query("SHOW server_version;");
    const oldServer = serverVersionFailure(version.rows[0].server_version);
    if (oldServer) stopAt({ status: "fail", label: "PostgreSQL version", summary: oldServer });
    requireAdminConnectionString(flags);
    adminPool = await requireAdminDb(flags).catch(connectionFailed);
  } catch (err) {
    await pool.end();
    throw err;
  }

  const stratumSchema = await findStratumSchema(pool, flags, adminPool).catch(async (err: unknown) => {
    await pool.end();
    await adminPool.end();
    throw err;
  });

  const results: CheckResult[] = [];

  try {
    // a. Database connectivity
    results.push(await checkConnectivity(pool));
    const patchLevel = await checkPatchLevel(pool);
    if (patchLevel) results.push(patchLevel);

    // b. Schema exists
    const schema = stratumSchema ?? "public";
    // The tables of the user are on the search path of the application login.
    const schemas = await checkedSchemas(pool, schema);
    results.push({ status: "pass", label: "Checked schemas", summary: schemas.join(", ") });
    const schemaWarning = await loginSchemaWarning(pool, adminPool);
    if (schemaWarning) results.push({ status: "warn", label: "Stratum schema", summary: schemaWarning });
    const schemaResult = await checkSchema(pool, schema);
    results.push(schemaResult);

    // Only run table-dependent checks if we have at least the core tables
    const hasCoreSchema =
      schemaResult.status === "pass" ||
      (schemaResult.status === "fail" && !schemaResult.summary.includes("No Stratum tables"));

    // The data checks read Stratum tables that have FORCE RLS. They run as
    // the control role on the admin login; without it they would see zero
    // rows and report a pass they never checked.
    let run: CrossTenantRunner | Error = new Error("not connected");

    if (hasCoreSchema) {
      // c, d. RLS, policies, the Stratum schema and the role model
      results.push(...(await setupChecks({ pool, adminPool, flags, controlRole, stratumSchema, schemas })));

      // e. Missing indexes
      results.push(await checkMissingIndexes(pool, schemas));

      run = await crossTenantRunner(adminPool, controlRole, stratumSchema).catch((err: unknown) =>
        err instanceof Error ? err : new Error(String(err)),
      );

      // f. Orphaned tenants
      results.push(await dataCheck(run, "Orphaned tenants", "tenants table", checkOrphanedTenants));

      // Tenant parent cycles
      results.push(await dataCheck(run, "Tenant parent cycles", "tenants table", checkParentCycles));

      // g. Stale API keys
      results.push(await dataCheck(run, "Stale API keys", "api_keys table", checkStaleApiKeys));

      results.push(await dataCheck(run, "Legacy API key hashes", "api_keys table", checkLegacyKeyHashes));

      // h. Expired API keys
      results.push(
        await dataCheck(run, "Expired API keys", "api_keys table (expires_at column may not exist)", checkExpiredApiKeys),
      );
    }

    // i. Encryption key (no DB required)
    results.push(checkEncryptionKey());

    // j. Tree depth
    if (hasCoreSchema) {
      const depthWarning = resolveDepthWarning(flags);
      results.push(
        await dataCheck(run, "Tree depth", "tenant tree depth", (client, schema) => checkTreeDepth(client, schema, depthWarning)),
      );
    }
  } finally {
    await pool.end();
    await adminPool.end();
  }

  // Print all results
  for (const result of results) {
    printResult(result);
  }
  // Summary
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const warnings = results.filter((r) => r.status === "warn").length;

  console.log();
  console.log(`  ${separator}`);

  const parts: string[] = [];
  parts.push(`${GREEN}${passed} passed${RESET}`);
  if (failed > 0) {
    parts.push(`${RED}${failed} failed${RESET}`);
  } else {
    parts.push(`${DIM}0 failed${RESET}`);
  }
  if (warnings > 0) {
    parts.push(`${YELLOW}${warnings} warning${warnings !== 1 ? "s" : ""}${RESET}`);
  } else {
    parts.push(`${DIM}0 warnings${RESET}`);
  }

  console.log(`  ${parts.join(", ")}`);
  console.log();

  if (failed > 0) {
    process.exit(1);
  }
}
