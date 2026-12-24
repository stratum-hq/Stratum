import type pg from "pg";
import { pinnedQuery, STRATUM_TABLES } from "@stratum-hq/lib";
import { stratumSchemas } from "./db.js";

/** The functions that the Stratum migrations create, as the list in @stratum-hq/lib has them. */
const STRATUM_FUNCTIONS = [
  "update_updated_at_column",
  "refuse_tenant_parent_cycle",
  "refuse_tenant_tree_column_change",
  "stratum_subtree_tenant_ids",
  "stratum_apply_control_role",
];

/**
 * The login $1 and each role it can take, and the owners whose rights reach
 * each tenant: a superuser, a BYPASSRLS role or a member of the control role $2.
 */
const ROLES = `r AS (
   SELECT oid FROM pg_roles WHERE rolname = $1::text
 ), reach AS (
   SELECT x.oid FROM pg_roles x, r
    WHERE x.oid = r.oid
       OR pg_has_role(r.oid, x.oid, CASE WHEN current_setting('server_version_num')::int >= 160000
                                          THEN 'SET' ELSE 'MEMBER' END)
       OR pg_has_role(r.oid, x.oid, 'MEMBER WITH ADMIN OPTION')
 ), owners AS (
   SELECT o.oid, o.rolname::text AS name FROM pg_roles o
    WHERE o.rolsuper OR o.rolbypassrls
       OR EXISTS (SELECT 1 FROM pg_roles c WHERE c.rolname = $2::text AND pg_has_role(o.oid, c.oid, 'MEMBER'))
 )`;

/**
 * Return one line for each object that the login of `app` can use and that
 * runs with the rights of an owner from ROLES:
 *
 * - a view without security_invoker, or a materialized view, that depends on
 *   a Stratum table of `schema`, directly or through another view;
 * - a SECURITY DEFINER function in `schemas` that is not from Stratum or from
 *   an extension. The catalog does not record what a function reads.
 *
 * `catalog` reads the catalog; any login can.
 */
export async function ownerRightsObjects(
  catalog: pg.Pool,
  app: pg.Pool,
  controlRole: string,
  schema: string,
  schemas: string[],
): Promise<string[]> {
  const login = (await pinnedQuery<{ me: string }>(app, "SELECT current_user::text AS me")).rows[0].me;
  const views = await pinnedQuery<{ kind: string; name: string; owner: string }>(
    catalog,
    `WITH RECURSIVE ${ROLES}, dep AS (
       SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $3::text AND c.relkind IN ('r', 'p') AND c.relname = ANY ($4::text[])
       UNION
       SELECT w.ev_class FROM dep
         JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = dep.oid
                         AND d.classid = 'pg_rewrite'::regclass
         JOIN pg_rewrite w ON w.oid = d.objid
     )
     SELECT c.relkind::text AS kind, format('%s.%s', n.nspname, c.relname) AS name, o.name AS owner
       FROM dep JOIN pg_class c ON c.oid = dep.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN owners o ON o.oid = c.relowner
      WHERE c.relkind IN ('v', 'm')
        AND NOT EXISTS (SELECT 1 FROM pg_options_to_table(c.reloptions) x
                         WHERE x.option_name = 'security_invoker' AND x.option_value::boolean)
        AND EXISTS (SELECT 1 FROM reach WHERE has_schema_privilege(reach.oid, n.oid, 'USAGE')
                                          AND has_any_column_privilege(reach.oid, c.oid, 'SELECT'))
      ORDER BY 2`,
    [login, controlRole, schema, [...STRATUM_TABLES]],
  );
  const functions = await pinnedQuery<{ name: string; owner: string }>(
    catalog,
    `WITH ${ROLES}
     SELECT format('%s.%s(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS name,
            o.name AS owner
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN owners o ON o.oid = p.proowner
      WHERE p.prosecdef AND n.nspname = ANY ($3::text[])
        AND NOT (n.nspname = ANY ($4::text[]) AND p.proname = ANY ($5::text[]))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND EXISTS (SELECT 1 FROM reach WHERE has_schema_privilege(reach.oid, n.oid, 'USAGE')
                                          AND has_function_privilege(reach.oid, p.oid, 'EXECUTE'))
      ORDER BY 1`,
    [login, controlRole, schemas, await stratumSchemas(catalog), STRATUM_FUNCTIONS],
  );
  return [
    ...views.rows.map((v) =>
      v.kind === "m"
        ? `materialized view ${v.name} (owner ${v.owner}): revoke SELECT from the application login`
        : `view ${v.name} (owner ${v.owner}): set security_invoker = true, or revoke SELECT from the application login`,
    ),
    ...functions.rows.map((f) => `review function ${f.name} (owner ${f.owner}): it is SECURITY DEFINER`),
  ];
}
