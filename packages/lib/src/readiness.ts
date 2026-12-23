/**
 * The conditions that a database meets before the 2.0 migration, as queries
 * that only read. `stratum doctor` uses them.
 *
 * Call each function that takes a client inside a transaction whose
 * search_path is PINNED_SEARCH_PATH, for the reason in pinned-query.ts.
 * `schema` is a schema name without quotes.
 */
import fs from "node:fs";
import path from "node:path";
import type pg from "pg";
import { integrityChecksPlpgsql, STRATUM_FUNCTIONS } from "./role-model.js";
import { quoteIdentifier } from "./pinned-query.js";
import { changedStratumPolicies, stratumPolicies } from "./stratum-policies.js";
import { STRATUM_TABLES } from "./stratum-tables.js";

/** Migration names that an earlier 1.x release recorded and no file has now. */
export const RENAMED_MIGRATION_NAMES: readonly string[] = Object.freeze(["002_sort_order.sql"]);

/** The triggers of the Stratum migrations on tenants that can use ancestry_ltree. */
const TENANT_LTREE_TRIGGERS = [
  "maintain_tenant_ancestry_ltree",
  "propagate_tenant_ancestry_ltree",
  "guard_tenant_tree_columns",
];

/** Text that reads the legacy setting or calls the function that does. */
const LEGACY_BYPASS_PATTERN = "app\\.bypass_rls|stratum_legacy_bypass";

/** Return the names of the migrations that this release of lib runs. */
export function migrationNames(): string[] {
  return fs
    .readdirSync(path.resolve(__dirname, "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/**
 * Return the schemas that have Stratum tables, in name order.
 *
 * A schema counts when its table tenants has the tree and isolation columns of
 * Stratum, so a table of the application with the name tenants does not.
 */
export async function stratumSchemas(db: pg.ClientBase): Promise<string[]> {
  const res = await db.query<{ schema: string }>(
    `SELECT n.nspname::text AS schema
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = 'tenants' AND c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
        AND (SELECT count(*) FROM pg_attribute a
              WHERE a.attrelid = c.oid AND NOT a.attisdropped
                AND a.attname IN ('parent_id', 'ancestry_path', 'isolation_strategy')) = 3
      ORDER BY 1`,
  );
  return res.rows.map((r) => r.schema);
}

/**
 * Return the objects of `schema` that the Stratum migrations did not put
 * there, as the integrity check of `db roles` finds them.
 */
export async function integrityProblems(db: pg.ClientBase, schema: string): Promise<string[]> {
  // A DO block takes no parameter and returns no row, so settings carry both.
  await db.query("SELECT set_config('stratum.integrity_schema', $1, true)", [schema]);
  await db.query(`DO $integrity$
DECLARE
  v_ns oid := to_regnamespace(quote_ident(current_setting('stratum.integrity_schema')));
  v_tables text[];
  v_functions text[];
  v_problems text[];
  r record;
BEGIN
${integrityChecksPlpgsql()}
  PERFORM set_config('stratum.integrity_findings', array_to_json(v_problems)::text, true);
END $integrity$`);
  const res = await db.query<{ findings: string }>("SELECT current_setting('stratum.integrity_findings') AS findings");
  return JSON.parse(res.rows[0].findings) as string[];
}

/**
 * Return one ALTER TABLE statement for each Stratum table of `schema` whose
 * owner the login is not a member of. Empty for a superuser.
 */
export async function ownerStatements(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ statement: string }>(
    `SELECT format('ALTER TABLE %I.%I OWNER TO %I;', n.nspname, c.relname, current_user) AS statement
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, pg_roles me
      WHERE me.rolname = current_user AND NOT me.rolsuper
        AND n.nspname = $1::text AND c.relname = ANY ($2::text[]) AND c.relkind IN ('r', 'p')
        AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
      ORDER BY c.relname`,
    [schema, [...STRATUM_TABLES]],
  );
  return res.rows.map((r) => r.statement);
}

/** A Stratum table that the policy of the control role does not cover. */
export interface ControlPolicyGap {
  table: string;
  /** True when the policy exists, but for another role. */
  otherRole: boolean;
}

/**
 * Return each Stratum table of `schema` that should have the policy
 * stratum_control_plane for `controlRole` only, and does not.
 */
export async function controlPolicyGaps(
  db: pg.ClientBase,
  schema: string,
  controlRole: string,
): Promise<ControlPolicyGap[]> {
  const tables = stratumPolicies()
    .filter((p) => p.to === "control")
    .map((p) => p.table);
  const res = await db.query<ControlPolicyGap>(
    `SELECT c.relname::text AS table, p.oid IS NOT NULL AS "otherRole"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = 'stratum_control_plane'
      WHERE n.nspname = $1::text AND c.relname = ANY ($2::text[]) AND c.relkind IN ('r', 'p')
        AND (p.oid IS NULL OR p.polroles <> ARRAY(SELECT oid FROM pg_roles WHERE rolname = $3::text))
      ORDER BY c.relname`,
    [schema, tables, controlRole],
  );
  return res.rows;
}

/**
 * Return the Stratum policies of `schema` that somebody changed so that they
 * read app.bypass_rls or call stratum_legacy_bypass().
 *
 * It takes a pool, because it creates temporary tables in its own
 * transaction, which it rolls back. The login needs the TEMP privilege.
 */
export async function changedLegacyPolicies(pool: pg.Pool, schema: string): Promise<string[]> {
  const shown = /^[a-z_][a-z0-9_]*$/.test(schema) ? schema : quoteIdentifier(schema);
  // Without the function of migration 032, no canonical policy can exist.
  const migrated = await pool.query<{ found: boolean }>("SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS found", [
    `${quoteIdentifier(schema)}.stratum_legacy_bypass()`,
  ]);
  if (!migrated.rows[0]?.found) return [];
  const pattern = new RegExp(LEGACY_BYPASS_PATTERN, "i");
  return (await changedStratumPolicies(pool, schema))
    .filter((p) => pattern.test(p.expressions))
    .map((p) => `policy ${p.name} on ${shown}.${p.table}`);
}

/**
 * Report whether row-level security hides no row of a Stratum table from the
 * login. Without this, a count of zero rows proves nothing.
 *
 * @throws When the table does not exist.
 */
export async function readsEveryRow(db: pg.ClientBase, schema: string, table: string): Promise<boolean> {
  const res = await db.query<{ every: boolean }>(
    `SELECT me.rolsuper OR me.rolbypassrls OR NOT row_security_active(t.oid) OR (
              EXISTS (SELECT 1 FROM pg_policy p, unnest(p.polroles) AS x(role)
                       WHERE p.polrelid = t.oid AND p.polname = 'stratum_control_plane' AND x.role <> 0
                         AND pg_has_role(current_user, x.role, 'USAGE'))
              AND NOT EXISTS (SELECT 1 FROM pg_policy p, unnest(p.polroles) AS x(role)
                               WHERE p.polrelid = t.oid AND NOT p.polpermissive
                                 AND CASE WHEN x.role = 0 THEN true ELSE pg_has_role(current_user, x.role, 'USAGE') END)
            ) AS every
       FROM pg_roles me, (SELECT $1::text::regclass::oid AS oid) t
      WHERE me.rolname = current_user`,
    [`${quoteIdentifier(schema)}.${quoteIdentifier(table)}`],
  );
  return res.rows[0]?.every === true;
}

/**
 * Report whether the legacy app.bypass_rls switch of `schema` is on. Check
 * readsEveryRow() for stratum_security first: a hidden row reads as off.
 */
export async function legacySwitchOn(db: pg.ClientBase, schema: string): Promise<boolean> {
  const res = await db.query<{ on: boolean }>(
    `SELECT COALESCE((SELECT legacy_guc_bypass FROM ${quoteIdentifier(schema)}.stratum_security WHERE id), false) AS on`,
  );
  return res.rows[0]?.on === true;
}

/**
 * Return each policy and function of the database that the Stratum migrations
 * did not create and that reads app.bypass_rls or calls
 * stratum_legacy_bypass().
 *
 * @param schemas - The schemas that have Stratum tables.
 */
export async function legacyBypassReferences(db: pg.ClientBase, schemas: readonly string[]): Promise<string[]> {
  const policies = await db.query<{ schema: string; table: string; name: string; what: string }>(
    `SELECT n.nspname::text AS schema, c.relname::text AS table, p.polname::text AS name,
            format('policy %I on %I.%I', p.polname, n.nspname, c.relname) AS what
       FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relpersistence <> 't'
        AND concat_ws(' ', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) ~* $1
      ORDER BY 4`,
    [LEGACY_BYPASS_PATTERN],
  );
  // A function with a SQL-standard body has an empty prosrc.
  const functions = await db.query<{ schema: string; name: string; what: string }>(
    `SELECT n.nspname::text AS schema, p.proname::text AS name, 'function ' || p.oid::regprocedure::text AS what
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_temp\\_%'
        AND p.prokind IN ('f', 'p')
        AND concat_ws(' ', COALESCE(pg_get_function_sqlbody(p.oid), p.prosrc), array_to_string(p.proconfig, ' ')) ~* $1
      ORDER BY 3`,
    [LEGACY_BYPASS_PATTERN],
  );
  const stratum = new Set(schemas);
  const canonical = new Set(stratumPolicies().map((p) => `${p.table}.${p.name}`));
  return [
    ...policies.rows.filter((r) => !(stratum.has(r.schema) && canonical.has(`${r.table}.${r.name}`))),
    ...functions.rows.filter((r) => !(stratum.has(r.schema) && STRATUM_FUNCTIONS.includes(r.name))),
  ].map((r) => r.what);
}

/**
 * Return the objects outside Stratum that depend on tenants.ancestry_ltree of
 * `schema`. PostgreSQL records no dependency for the body of a PL/pgSQL
 * function, so this list cannot name one.
 */
export async function ancestryLtreeDependents(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ what: string }>(
    `WITH t AS (
       SELECT c.oid, c.relnamespace, a.attnum
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'ancestry_ltree' AND NOT a.attisdropped
        WHERE n.nspname = $1::text AND c.relname = 'tenants'
     )
     SELECT DISTINCT CASE
              WHEN w.rulename = '_RETURN' THEN
                CASE v.relkind WHEN 'm' THEN 'materialized view ' ELSE 'view ' END || w.ev_class::regclass::text
              ELSE pg_describe_object(d.classid, d.objid, d.objsubid)
            END AS what
       FROM t JOIN pg_depend d
         ON d.refclassid = 'pg_class'::regclass AND d.refobjid = t.oid AND d.refobjsubid = t.attnum
       LEFT JOIN pg_rewrite w ON d.classid = 'pg_rewrite'::regclass AND w.oid = d.objid
       LEFT JOIN pg_class v ON v.oid = w.ev_class
       LEFT JOIN pg_trigger g ON d.classid = 'pg_trigger'::regclass AND g.oid = d.objid
       LEFT JOIN pg_class i ON d.classid = 'pg_class'::regclass AND i.oid = d.objid
      WHERE NOT COALESCE(g.tgrelid = t.oid AND g.tgname = ANY ($2::text[]), false)
        AND NOT COALESCE(i.relnamespace = t.relnamespace AND i.relname = 'idx_tenant_ancestry', false)
      ORDER BY 1`,
    [schema, TENANT_LTREE_TRIGGERS],
  );
  return res.rows.map((r) => r.what);
}
