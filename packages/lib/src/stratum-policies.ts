import type pg from "pg";
import { STRATUM_CONTROL_ROLE } from "./migration-sql.js";
import { PINNED_SEARCH_PATH, quoteIdentifier, schemaOfTable } from "./pinned-query.js";

/**
 * The canonical row-level security of the Stratum tables of 2.0: the tables
 * that have it and every policy on them. stratum_apply_control_role(), which
 * baseline.sql and the 2.0 migration define, drops every policy on these
 * tables and re-creates exactly this set (a unit test checks that the
 * function's SQL is the one policiesPlpgsql() renders), and
 * stratumPolicyDrift() compares a database with it.
 */

/** The Stratum tables with row-level security enabled and forced. */
export const STRATUM_RLS_TABLES: readonly string[] = Object.freeze([
  "tenants",
  "config_entries",
  "permission_policies",
  "audit_logs",
  "webhook_events",
  "webhook_deliveries",
  "webhooks",
  "consent_records",
  "abac_policies",
  "api_keys",
  "tenant_domains",
  "roles",
  "principal_roles",
  "usage_events",
  "regions",
]);

export interface StratumPolicy {
  table: string;
  name: string;
  cmd: "ALL" | "SELECT";
  /** "control" for the control role, else PUBLIC. */
  to: "control" | "public";
  using: string;
  check: string | null;
}

const CURRENT_TENANT = "NULLIF(current_setting('app.current_tenant_id', true), '')::uuid";
const SUBTREE = "((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[])";
const SCOPE = "current_setting('app.tenant_scope', true) = 'subtree'";

/** Tables whose rows carry tenant_id. */
const TENANT_ID_TABLES = [
  "config_entries",
  "permission_policies",
  "audit_logs",
  "webhook_events",
  "webhooks",
  "consent_records",
  "abac_policies",
  "api_keys",
  "tenant_domains",
  "roles",
  "usage_events",
];

/** Tables without the subtree read: only their own tenant reads their rows. */
const EXACT_TENANT_TABLES = ["webhooks", "api_keys", "tenant_domains"];
const SUBTREE_TENANT_ID_TABLES = TENANT_ID_TABLES.filter((t) => !EXACT_TENANT_TABLES.includes(t));

/** Rows scoped through a parent table: the scope of the parent's tenant_id. */
const VIA_PARENT: Record<string, string> = {
  webhook_deliveries: "SELECT 1 FROM %1$I.webhook_events we WHERE we.id = webhook_deliveries.event_id AND we.tenant_id",
  principal_roles: "SELECT 1 FROM %1$I.roles r WHERE r.id = principal_roles.role_id AND r.tenant_id",
};

/** Every canonical policy, in a fixed order. */
export function stratumPolicies(): StratumPolicy[] {
  const policies: StratumPolicy[] = [];
  const isolation = (table: string, scope: string): void => {
    policies.push({ table, name: "tenant_isolation", cmd: "ALL", to: "public", using: scope, check: scope });
  };
  const subtree = (table: string, scope: string): void => {
    policies.push({ table, name: "tenant_subtree_read", cmd: "SELECT", to: "public", using: `${SCOPE} AND ${scope}`, check: null });
  };

  for (const table of TENANT_ID_TABLES) isolation(table, `tenant_id = ${CURRENT_TENANT}`);
  isolation("tenants", `id = ${CURRENT_TENANT}`);
  for (const [table, join] of Object.entries(VIA_PARENT)) isolation(table, `EXISTS (${join} = ${CURRENT_TENANT})`);

  for (const table of SUBTREE_TENANT_ID_TABLES) {
    subtree(table, table === "config_entries" ? `tenant_id = ANY ${SUBTREE} AND NOT sensitive` : `tenant_id = ANY ${SUBTREE}`);
  }
  subtree("tenants", `id = ANY ${SUBTREE}`);
  for (const [table, join] of Object.entries(VIA_PARENT)) subtree(table, `EXISTS (${join} = ANY ${SUBTREE})`);

  for (const table of STRATUM_RLS_TABLES) {
    policies.push({ table, name: "stratum_control_plane", cmd: "ALL", to: "control", using: "true", check: "true" });
  }
  return policies;
}

/**
 * The CREATE POLICY statement of `p`, with the format() placeholders %1$I for
 * the schema and, for the control role, %2$I for the role. Every Stratum
 * object the expressions name is qualified with the schema, because
 * stratum_apply_control_role() runs with search_path = pg_catalog, pg_temp.
 */
function createPolicyTemplate(p: StratumPolicy): string {
  const to = p.to === "control" ? " AS PERMISSIVE FOR ALL TO %2$I" : ` FOR ${p.cmd}`;
  const check = p.check === null ? "" : ` WITH CHECK (${p.check})`;
  return `CREATE POLICY ${p.name} ON %1$I.${p.table}${to} USING (${p.using})${check}`;
}

/**
 * `text` with the schema placeholder replaced by `schema`, for the canonical
 * policies that stratumPolicyDrift() puts on temporary tables: the functions
 * and tables they name are the live Stratum ones, as in the live policies.
 */
function inSchema(text: string, schema: string): string {
  return text.split("%1$I.").join(`${quoteIdentifier(schema)}.`);
}

/**
 * The PL/pgSQL statements of stratum_apply_control_role() that reset the
 * row-level security of the Stratum tables: every policy on them is dropped,
 * RLS is enabled and forced, and the canonical policies are created. They
 * expect the variables v_schema, v_role, v_table and v_policy.
 */
export function policiesPlpgsql(): string {
  const lines = [
    "  FOREACH v_table IN ARRAY v_tables LOOP",
    "    FOR v_policy IN",
    "      SELECT p.polname FROM pg_policy p WHERE p.polrelid = format('%I.%I', v_schema, v_table)::regclass",
    "    LOOP",
    "      EXECUTE format('DROP POLICY %I ON %I.%I', v_policy, v_schema, v_table);",
    "    END LOOP;",
    "    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, v_table);",
    "    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_schema, v_table);",
    "  END LOOP;",
  ];
  for (const p of stratumPolicies()) {
    const args = p.to === "control" ? "v_schema, v_role" : "v_schema";
    lines.push(`  EXECUTE format($pol$${createPolicyTemplate(p)}$pol$, ${args});`);
  }
  return lines.join("\n");
}

export interface PolicyDriftOptions {
  /** The control role. Default: the role of the database's stratum_control_plane policies, else stratum_control. */
  controlRole?: string;
}

/**
 * The differences between the row-level security of the Stratum tables in
 * the schema of `tenants` (on the search path of `pool`) and the canonical
 * set: tables without RLS enabled and forced, and policies that are missing,
 * extra, or differ in command, roles or expressions. Empty when they match.
 * Before the control role is applied (no stratum_control_plane policy
 * anywhere), the control policies are not expected.
 *
 * The canonical expressions are deparsed by the same server: the check
 * creates temporary tables with the same names and columns, puts the
 * canonical policies on them, and compares pg_get_expr() of both, all in a
 * transaction that it rolls back. It needs only the TEMP privilege. The
 * transaction's search path is pg_catalog only (see pinned-query.ts), so
 * both sides print the Stratum names with their schema.
 */
export async function stratumPolicyDrift(pool: pg.Pool, options: PolicyDriftOptions = {}): Promise<string[]> {
  const nsp = await schemaOfTable(pool);
  if (!nsp) return ["the tenants table was not found; run the Stratum migrations"];
  return (await compareInTransaction(pool, nsp, options, false)).map((d) => d.message);
}

/** One difference between the row-level security of a Stratum table and the canonical set. */
export interface PolicyDifference {
  table: string;
  /** "unknown" is a policy that is not from Stratum. */
  kind: "table missing" | "rls" | "policy missing" | "policy changed" | "unknown policy";
  /** The policy, for the kinds that concern one. */
  policy?: string;
  /** The USING and WITH CHECK expressions of a changed policy, unless they are the canonical ones. */
  expressions?: string;
  message: string;
}

/**
 * Return every difference between the row-level security of the Stratum
 * tables of `schema` and the canonical set with the policies of
 * `controlRole`. It compares as stratumPolicyDrift() does, with three
 * differences: the control policies are always expected, a missing table is a
 * difference, and a missing role, table or function makes each policy that
 * needs it a difference and not an error.
 */
export async function policyDifferences(
  pool: pg.Pool,
  schema: string,
  controlRole: string,
): Promise<PolicyDifference[]> {
  return compareInTransaction(pool, schema, { controlRole }, true);
}

/**
 * Return the policies of `expected` that the server can create for `schema`:
 * the control role, tables and functions that they name exist.
 */
async function creatablePolicies(
  client: pg.ClientBase,
  schema: string,
  control: string,
  expected: readonly StratumPolicy[],
): Promise<Set<StratumPolicy>> {
  const named = (p: StratumPolicy): string[] => [...p.using.matchAll(/%1\$I\.(\w+)/g)].map((m) => m[1]);
  const res = await client.query<{ role: boolean; names: string[] }>(
    `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $2::text) AS role,
            ARRAY(SELECT c.relname::text FROM pg_class c WHERE c.relnamespace = n.oid
                  UNION SELECT p.proname::text FROM pg_proc p WHERE p.pronamespace = n.oid AND p.pronargs = 0) AS names
       FROM pg_namespace n WHERE n.nspname = $1::text`,
    [schema, control],
  );
  const { role, names } = res.rows[0];
  return new Set(expected.filter((p) => (p.to !== "control" || role) && named(p).every((n) => names.includes(n))));
}

async function compareInTransaction(
  pool: pg.Pool,
  nsp: string,
  options: PolicyDriftOptions,
  strict: boolean,
): Promise<PolicyDifference[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path = ${PINNED_SEARCH_PATH}`);
    const ns = await client.query<{ control: string | null }>(
      `SELECT (SELECT min(r::text) FROM pg_policies p, unnest(p.roles) r
                WHERE p.policyname = 'stratum_control_plane' AND p.schemaname = $1::text
                  AND p.tablename = ANY ($2::text[])) AS control`,
      [nsp, [...STRATUM_RLS_TABLES]],
    );
    const applied = strict || ns.rows[0].control !== null;
    const control = options.controlRole ?? ns.rows[0].control ?? STRATUM_CONTROL_ROLE;
    const expected = stratumPolicies().filter((p) => applied || p.to !== "control");
    return await comparePolicies(client, nsp, control, { tables: STRATUM_RLS_TABLES, policies: expected }, strict);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** The row-level security that a schema is compared with. */
export interface PolicySet {
  tables: readonly string[];
  policies: readonly StratumPolicy[];
}

/**
 * Compare the row-level security of `tables` in the schema `nsp` with
 * `policies`. `strict` adds the differences of policyDifferences().
 *
 * It creates temporary tables. Call it in a transaction, or after a savepoint,
 * that the caller rolls back, with the search_path PINNED_SEARCH_PATH.
 */
export async function comparePolicies(
  client: pg.ClientBase,
  nsp: string,
  control: string,
  { tables, policies: expected }: PolicySet,
  strict: boolean,
): Promise<PolicyDifference[]> {
  const policyQuery = (namespace: string) =>
    client.query<{ tbl: string; name: string; permissive: boolean; cmd: string; roles: string[]; qual: string | null; chk: string | null }>(
      `SELECT c.relname AS tbl, p.polname AS name, p.polpermissive AS permissive, p.polcmd::text AS cmd,
              ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r)::text END FROM unnest(p.polroles) r ORDER BY 1) AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS chk
         FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text) AND c.relname = ANY ($2::text[])`,
      [namespace, tables],
    );

  const found: PolicyDifference[] = [];
  const flags = await client.query<{ relname: string; on: boolean; forced: boolean }>(
    `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
      WHERE c.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text) AND c.relname = ANY ($2::text[])`,
    [nsp, tables],
  );
  for (const f of flags.rows) {
    if (!f.on || !f.forced) {
      found.push({ table: f.relname, kind: "rls", message: `${f.relname}: row-level security is not enabled and forced` });
    }
  }
  const live = (await policyQuery(nsp)).rows;

  // The canonical policies, on temporary tables of the same names and columns.
  const columns = await client.query<{ relname: string; cols: string }>(
    `SELECT c.relname, string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' ORDER BY a.attnum) AS cols
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relnamespace = (SELECT n.oid FROM pg_namespace n WHERE n.nspname = $1::text) AND c.relname = ANY ($2::text[])
      GROUP BY c.relname`,
    [nsp, tables],
  );
  const present = new Set(columns.rows.map((t) => t.relname));
  if (strict) {
    for (const table of tables.filter((t) => !present.has(t))) {
      found.push({ table, kind: "table missing", message: `${table}: the table is missing` });
    }
  }
  const creatable = strict ? await creatablePolicies(client, nsp, control, expected) : new Set(expected);
  for (const t of columns.rows) {
    await client.query(`CREATE TEMP TABLE pg_temp."${t.relname}" (${t.cols}) ON COMMIT DROP`);
  }
  for (const p of expected) {
    if (!present.has(p.table) || !creatable.has(p)) continue;
    const to = p.to === "control" ? ` AS PERMISSIVE FOR ALL TO ${quoteIdentifier(control)}` : ` FOR ${p.cmd}`;
    const check = p.check === null ? "" : ` WITH CHECK (${inSchema(p.check, nsp)})`;
    await client.query(`CREATE POLICY ${p.name} ON pg_temp."${p.table}"${to} USING (${inSchema(p.using, nsp)})${check}`);
  }
  const temp = await client.query<{ nsp: string }>("SELECT pg_my_temp_schema()::regnamespace::text AS nsp");
  const canonical = (await policyQuery(temp.rows[0].nsp)).rows;

  const key = (r: { tbl: string; name: string }) => `${r.tbl}.${r.name}`;
  const liveByKey = new Map(live.map((r) => [key(r), r]));
  const missing = (table: string, policy: string) =>
    found.push({ table, policy, kind: "policy missing", message: `${table}: policy ${policy} is missing` });
  const changed = (l: { tbl: string; name: string; qual: string | null; chk: string | null }, sameText: boolean) =>
    found.push({
      table: l.tbl,
      policy: l.name,
      kind: "policy changed",
      expressions: sameText ? undefined : `${l.qual ?? ""} ${l.chk ?? ""}`,
      message: `${l.tbl}: policy ${l.name} differs from the Stratum policy`,
    });
  for (const c of canonical) {
    const l = liveByKey.get(key(c));
    if (!l) {
      missing(c.tbl, c.name);
      continue;
    }
    liveByKey.delete(key(c));
    const differs =
      l.permissive !== c.permissive ||
      l.cmd !== c.cmd ||
      l.roles.join(",") !== c.roles.join(",") ||
      l.qual !== c.qual ||
      l.chk !== c.chk;
    if (differs) changed(l, l.qual === c.qual && l.chk === c.chk);
  }
  // Nothing can show that a policy without its canonical form is correct.
  for (const p of expected) {
    if (!present.has(p.table) || creatable.has(p)) continue;
    const l = liveByKey.get(`${p.table}.${p.name}`);
    if (l) {
      liveByKey.delete(key(l));
      changed(l, false);
    } else {
      missing(p.table, p.name);
    }
  }
  for (const l of liveByKey.values()) {
    found.push({
      table: l.tbl,
      policy: l.name,
      kind: "unknown policy",
      message: `${l.tbl}: policy ${l.name} is not a Stratum policy`,
    });
  }
  return found;
}
