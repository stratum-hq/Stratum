/**
 * The queries of the preconditions of the 2.0 migration. They only read, and
 * they compare a schema with the 1.11 lists of schema-1x.ts.
 *
 * Call each function that takes a client inside a transaction whose
 * search_path is PINNED_SEARCH_PATH, for the reason in pinned-query.ts.
 * `schema` is a schema name without quotes.
 */
import type pg from "pg";
import { INTEGRITY_LISTS, integrityChecksPlpgsql, type IntegrityLists } from "./role-model.js";
import { quoteIdentifier, withPinnedSearchPath } from "./pinned-query.js";
import {
  CONTROL_ROLE_FUNCTIONS_1X,
  FUNCTION_BODY_MD5_1X,
  FUNCTIONS_1X,
  policies1x,
  RLS_TABLES_1X,
  SUPERSEDED_FUNCTION_BODY_MD5_1X,
  TABLES_1X,
} from "./schema-1x.js";

/** The triggers of the 1.x migrations on tenants that can use ancestry_ltree. */
const TENANT_LTREE_TRIGGERS = [
  "maintain_tenant_ancestry_ltree",
  "propagate_tenant_ancestry_ltree",
  "guard_tenant_tree_columns",
];

/** Text that reads the legacy setting or calls the function that does. */
const LEGACY_BYPASS_PATTERN = "app\\.bypass_rls|stratum_legacy_bypass";

/**
 * Return the schemas that have Stratum tables, in name order.
 *
 * A schema counts when it has a function or table that only Stratum creates,
 * so that a lost table tenants does not hide the schema. A schema at an early
 * 1.x migration has none of them. It counts when it has the table _migrations
 * and a table tenants with the tree and isolation columns of Stratum. A copy
 * of tenants alone, or a table of the application with that name, does not.
 */
export async function stratumSchemas(db: pg.ClientBase): Promise<string[]> {
  const res = await db.query<{ schema: string }>(
    `SELECT n.nspname::text AS schema
       FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_%' AND (
        (EXISTS (SELECT 1 FROM pg_class m
                  WHERE m.relnamespace = n.oid AND m.relname = '_migrations' AND m.relkind IN ('r', 'p'))
         AND EXISTS (
          SELECT 1 FROM pg_class c
           WHERE c.relnamespace = n.oid AND c.relname = 'tenants' AND c.relkind IN ('r', 'p')
             AND (SELECT count(*) FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND NOT a.attisdropped
                     AND a.attname IN ('parent_id', 'ancestry_path', 'isolation_strategy')) = 3))
        OR EXISTS (SELECT 1 FROM pg_class c
                    WHERE c.relnamespace = n.oid AND c.relname = 'stratum_security' AND c.relkind IN ('r', 'p'))
        OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = n.oid
                    AND p.proname IN ('stratum_apply_control_role', 'stratum_legacy_bypass', 'stratum_subtree_tenant_ids')))
      ORDER BY 1`,
  );
  return res.rows.map((r) => r.schema);
}

/**
 * Return the objects of `schema` that the Stratum migrations did not put
 * there, as the integrity check of `db roles` finds them.
 */
export async function integrityProblems(
  db: pg.ClientBase,
  schema: string,
  lists: IntegrityLists = {
    tables: TABLES_1X,
    functions: FUNCTIONS_1X,
    bodyMd5: FUNCTION_BODY_MD5_1X,
    supersededBodyMd5: SUPERSEDED_FUNCTION_BODY_MD5_1X,
  },
): Promise<string[]> {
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
${integrityChecksPlpgsql(lists)}
  PERFORM set_config('stratum.integrity_findings', array_to_json(v_problems)::text, true);
END $integrity$`);
  const res = await db.query<{ findings: string }>("SELECT current_setting('stratum.integrity_findings') AS findings");
  return JSON.parse(res.rows[0].findings) as string[];
}

/**
 * Return the objects on the Stratum tables of a 2.0 schema that the Stratum
 * migrations did not put there: the integrity check of `stratum db roles`,
 * which this runs without a change to the database.
 *
 * @param pool - A pool of any login that can read the catalog.
 * @param schema - The schema of the Stratum tables, without quotes.
 * @returns One line for each object. Empty when there is none.
 */
export function schemaIntegrityProblems(pool: pg.Pool, schema: string): Promise<string[]> {
  return withPinnedSearchPath(pool, (client) => integrityProblems(client, schema, INTEGRITY_LISTS));
}

/**
 * Return one ALTER statement for each Stratum table of `schema` whose owner
 * the login is not a member of, and for each such function that the control
 * role does not own by design: 2.0 changes or drops both. Empty for a
 * superuser.
 */
export async function ownerStatements(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ statement: string }>(
    `SELECT format('ALTER TABLE %I.%I OWNER TO %I;', n.nspname, c.relname, current_user) AS statement
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, pg_roles me
      WHERE me.rolname = current_user AND NOT me.rolsuper
        AND n.nspname = $1::text AND c.relname = ANY ($2::text[]) AND c.relkind IN ('r', 'p')
        AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
     UNION ALL
     SELECT format('ALTER FUNCTION %I.%I(%s) OWNER TO %I;', n.nspname, p.proname, oidvectortypes(p.proargtypes), current_user)
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, pg_roles me
      WHERE me.rolname = current_user AND NOT me.rolsuper
        AND n.nspname = $1::text AND p.proname = ANY ($3::text[])
        AND NOT pg_has_role(current_user, p.proowner, 'USAGE')
      ORDER BY 1`,
    [schema, TABLES_1X, Object.keys(FUNCTION_BODY_MD5_1X)],
  );
  return res.rows.map((r) => r.statement);
}

/**
 * Return what stratum_apply_control_role() gives `schema` besides the
 * policies, and what is not there: its functions, with the body, the settings
 * and the owner, and the rights of the control role on the Stratum tables and
 * on the schema.
 */
export async function controlRoleProblems(
  db: pg.ClientBase,
  schema: string,
  controlRole: string,
): Promise<string[]> {
  const problems: string[] = [];
  for (const { name, securityDefiner, stable, body } of CONTROL_ROLE_FUNCTIONS_1X) {
    const res = await db.query<{ same: boolean }>(
      `SELECT p.prosrc = format($3::text, $1::text, $4::text)
              AND p.prosecdef = $5::boolean AND p.provolatile = $6::"char"
              AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
              AND pg_get_userbyid(p.proowner) = $4::text AS same
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1::text AND p.proname = $2::text AND p.pronargs = 0`,
      [schema, name, body, controlRole, securityDefiner, stable ? "s" : "v"],
    );
    if (res.rows.length === 0) problems.push(`function ${name} is missing`);
    else if (!res.rows[0].same) problems.push(`function ${name} is not as Stratum creates it for the control role`);
  }
  const rights = await db.query<{ what: string }>(
    `SELECT format('the control role has no %s right on %s', x.priv, c.relname) AS what
       FROM pg_roles r, pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
            unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS x(priv)
      WHERE r.rolname = $2::text AND n.nspname = $1::text AND c.relname = ANY ($3::text[]) AND c.relkind IN ('r', 'p')
        AND NOT has_table_privilege(r.oid, c.oid, x.priv)
     UNION ALL
     SELECT format('the control role has no %s right on the schema', x.priv)
       FROM pg_roles r, pg_namespace n, unnest(ARRAY['USAGE', 'CREATE']) AS x(priv)
      WHERE r.rolname = $2::text AND n.nspname = $1::text AND NOT has_schema_privilege(r.oid, n.oid, x.priv)
     ORDER BY 1`,
    [schema, controlRole, RLS_TABLES_1X],
  );
  return [...problems, ...rights.rows.map((r) => r.what)];
}

/**
 * Return the statements that a superuser runs before the control role can be
 * applied to any schema of the database. stratum_apply_control_role() refuses
 * a control role that can log in, and a database whose policies name another
 * control role.
 */
export async function controlRoleBlockers(db: pg.ClientBase, controlRole: string): Promise<string[]> {
  const res = await db.query<{ statement: string }>(
    `SELECT format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS;', rolname) AS statement
       FROM pg_roles WHERE rolname = $1::text AND (rolcanlogin OR rolsuper OR rolbypassrls)
     UNION ALL
     (SELECT format('DROP POLICY stratum_control_plane ON %I.%I;', n.nspname, c.relname)
        FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE p.polname = 'stratum_control_plane'
         AND p.polroles <> ARRAY(SELECT oid FROM pg_roles WHERE rolname = $1::text)
       ORDER BY n.nspname, c.relname)`,
    [controlRole],
  );
  return res.rows.map((r) => r.statement);
}

/**
 * Return the Stratum tables of `schema` that do not exist, and the Stratum
 * functions that `db roles` does not create and that do not exist.
 */
export async function missingObjects(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ what: string }>(
    `SELECT 'table ' || t.name AS what FROM unnest($2::text[]) t(name), pg_namespace n
      WHERE n.nspname = $1::text AND NOT EXISTS (
        SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid AND c.relname = t.name AND c.relkind IN ('r', 'p'))
     UNION ALL
     SELECT 'function ' || f.name FROM unnest($3::text[]) f(name), pg_namespace n
      WHERE n.nspname = $1::text AND NOT EXISTS (
        SELECT 1 FROM pg_proc p WHERE p.pronamespace = n.oid AND p.proname = f.name)`,
    [schema, TABLES_1X, Object.keys(FUNCTION_BODY_MD5_1X)],
  );
  return res.rows.map((r) => r.what);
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
 * stratum_legacy_bypass(), and each other object, such as a view, that
 * depends on that function: 2.0 removes it.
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
  // A function with a SQL-standard body has an empty prosrc. A function can
  // also call the legacy function in the default of a parameter, which only
  // pg_depend shows.
  const functions = await db.query<{ schema: string; name: string; args: string; what: string }>(
    `SELECT n.nspname::text AS schema, p.proname::text AS name, oidvectortypes(p.proargtypes) AS args,
            'function ' || p.oid::regprocedure::text AS what
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_temp\\_%'
        AND p.prokind IN ('f', 'p')
        AND (concat_ws(' ', COALESCE(pg_get_function_sqlbody(p.oid), p.prosrc), array_to_string(p.proconfig, ' ')) ~* $1
             OR EXISTS (SELECT 1 FROM pg_depend d JOIN pg_proc l ON l.oid = d.refobjid
                          JOIN pg_namespace ln ON ln.oid = l.pronamespace
                         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_proc'::regclass
                           AND ln.nspname = ANY ($2::text[]) AND l.proname = 'stratum_legacy_bypass' AND l.pronargs = 0))
      ORDER BY 3`,
    [LEGACY_BYPASS_PATTERN, [...schemas]],
  );
  const dependents = await db.query<{ what: string }>(
    `SELECT DISTINCT CASE
              WHEN w.rulename = '_RETURN' THEN
                CASE v.relkind WHEN 'm' THEN 'materialized view ' ELSE 'view ' END || w.ev_class::regclass::text
              ELSE pg_describe_object(d.classid, d.objid, d.objsubid)
            END AS what
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_depend d ON d.refclassid = 'pg_proc'::regclass AND d.refobjid = p.oid
       LEFT JOIN pg_rewrite w ON d.classid = 'pg_rewrite'::regclass AND w.oid = d.objid
       LEFT JOIN pg_class v ON v.oid = w.ev_class
      WHERE n.nspname = ANY ($1::text[]) AND p.proname = 'stratum_legacy_bypass' AND p.pronargs = 0
        AND d.classid NOT IN ('pg_policy'::regclass, 'pg_proc'::regclass)
      ORDER BY 1`,
    [[...schemas]],
  );
  // An overload of a Stratum function is not from Stratum.
  const signature = (name: string): string => (name === "stratum_apply_control_role" ? "text, text" : "");
  const stratum = new Set(schemas);
  const canonical = new Set(policies1x().map((p) => `${p.table}.${p.name}`));
  return [
    ...policies.rows.filter((r) => !(stratum.has(r.schema) && canonical.has(`${r.table}.${r.name}`))),
    ...functions.rows.filter((r) => !(stratum.has(r.schema) && FUNCTIONS_1X.includes(r.name) && r.args === signature(r.name))),
    ...dependents.rows,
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

/**
 * Return the objects that depend on what the 2.0 migration drops in `schema`
 * and that no other check names: the table stratum_security with its row type,
 * and the two ancestry_ltree functions. The migration drops nothing with
 * CASCADE, so each of them makes it fail.
 */
export async function droppedObjectDependents(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ what: string }>(
    `WITH r AS (
       SELECT c.oid, c.relname, c.reltype FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1::text AND c.relname IN ('stratum_security', 'tenants') AND c.relkind IN ('r', 'p')
     ), s AS (
       SELECT oid, reltype FROM r WHERE relname = 'stratum_security'
     ), dropped (classid, objid) AS (
       SELECT 'pg_class'::regclass, s.oid FROM s
       UNION ALL
       SELECT 'pg_type'::regclass, t.oid FROM s JOIN pg_type t ON t.oid = s.reltype OR t.typelem = s.reltype
       UNION ALL
       SELECT 'pg_proc'::regclass, p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1::text AND p.proname IN ('maintain_ancestry_ltree', 'propagate_ancestry_ltree')
          AND p.pronargs = 0
     )
     SELECT DISTINCT CASE
              WHEN w.rulename = '_RETURN' THEN
                CASE v.relkind WHEN 'm' THEN 'materialized view ' ELSE 'view ' END || w.ev_class::regclass::text
              ELSE pg_describe_object(d.classid, d.objid, d.objsubid)
            END AS what
       FROM dropped x
       JOIN pg_depend d ON d.refclassid = x.classid AND d.refobjid = x.objid AND d.deptype = 'n'
       LEFT JOIN pg_rewrite w ON d.classid = 'pg_rewrite'::regclass AND w.oid = d.objid
       LEFT JOIN pg_class v ON v.oid = w.ev_class
       LEFT JOIN pg_trigger g ON d.classid = 'pg_trigger'::regclass AND g.oid = d.objid
      -- The constraints and the other parts of stratum_security go with it.
      WHERE NOT EXISTS (SELECT 1 FROM pg_depend own JOIN s ON own.refobjid = s.oid
                         WHERE own.classid = d.classid AND own.objid = d.objid
                           AND own.refclassid = 'pg_class'::regclass AND own.deptype IN ('a', 'i'))
        -- The migration drops its own triggers before their functions.
        AND NOT COALESCE(g.tgname = ANY ($2::text[]) AND g.tgrelid = (SELECT oid FROM r WHERE relname = 'tenants'), false)
      ORDER BY 1`,
    [schema, TENANT_LTREE_TRIGGERS],
  );
  return res.rows.map((r) => r.what);
}

/**
 * Return one ALTER statement that gives the current login each function of
 * `schema` that stratum_apply_control_role() does not re-create. Applying the
 * control role moves such a function from a login that is not a member.
 */
export async function functionOwnerStatements(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ statement: string }>(
    `SELECT format('ALTER FUNCTION %I.%I(%s) OWNER TO %I;', n.nspname, p.proname, oidvectortypes(p.proargtypes), current_user)
         AS statement
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1::text AND p.proname = ANY ($2::text[])
      ORDER BY 1`,
    [schema, Object.keys(FUNCTION_BODY_MD5_1X)],
  );
  return res.rows.map((r) => r.statement);
}

/**
 * Return one DROP statement for each policy on stratum_security of `schema`
 * that is not from Stratum. Such a policy can hide the legacy switch.
 */
export async function dropSwitchPolicyStatements(db: pg.ClientBase, schema: string): Promise<string[]> {
  const res = await db.query<{ statement: string }>(
    `SELECT format('DROP POLICY %I ON %I.%I;', p.polname, n.nspname, c.relname) AS statement
       FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1::text AND c.relname = 'stratum_security' AND p.polname <> 'stratum_control_plane'
      ORDER BY 1`,
    [schema],
  );
  return res.rows.map((r) => r.statement);
}
