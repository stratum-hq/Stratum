import type pg from "pg";
import type { StratumLogger } from "./logger.js";
import { STRATUM_TABLES } from "./stratum-tables.js";
import { STRATUM_CONTROL_ROLE, assertRoleName } from "./migration-sql.js";
import { pinnedQuery, quoteIdentifier, schemaOfTable } from "./pinned-query.js";

/**
 * The role model of the control role.
 *
 * - The control role (default stratum_control) is NOLOGIN. Every Stratum
 *   table has a stratum_control_plane policy for it, and it owns the
 *   SECURITY DEFINER helpers.
 * - The admin login backs the library's adminPool. It is a member of the
 *   control role (INHERIT), owns the Stratum objects and runs the migrations.
 *   It needs neither SUPERUSER nor BYPASSRLS.
 * - The application login is not a member of the control role, owns nothing
 *   of Stratum's, and may read only the tables in APP_READ_TABLES.
 */

/** The Stratum tables the application role may read; it may write none. */
export const APP_READ_TABLES: readonly string[] = Object.freeze([
  "tenants",
  "config_entries",
  "permission_policies",
  "audit_logs",
  "webhook_events",
  "webhook_deliveries",
  "consent_records",
  "abac_policies",
  "roles",
  "principal_roles",
  "usage_events",
]);

/** Tables whose rows hold credentials or infrastructure; the application role reads none of them. */
const CREDENTIAL_TABLES = ["api_keys", "webhooks", "regions", "tenant_domains"];

/** The predefined roles of PostgreSQL that give access to the files and programs of the server. */
const SERVER_FILE_ROLES = ["pg_read_server_files", "pg_write_server_files", "pg_execute_server_program"];

/**
 * The functions of the Stratum schema, which the application role must not own.
 * The 1.x functions that a 2.0 schema does not have are not in the list.
 */
export const STRATUM_FUNCTIONS = [
  "update_updated_at_column",
  "refuse_tenant_parent_cycle",
  "refuse_tenant_tree_column_change",
  "stratum_subtree_tenant_ids",
  "stratum_apply_control_role",
];

/**
 * The md5 of the body (pg_proc.prosrc) of each Stratum function that
 * stratum_apply_control_role() does not re-create, as baseline.sql and the
 * migrations define it. A unit test derives them from those files.
 */
export const STRATUM_FUNCTION_BODY_MD5: Readonly<Record<string, string>> = Object.freeze({
  update_updated_at_column: "301a884953d37769916294bb60562e05",
  stratum_apply_control_role: "90f9e37815bfdb949c64c99bf0827eef",
});

/**
 * The md5 of bodies that an earlier migration gave a function. The integrity
 * check accepts them, so that `stratum db roles` also runs on a database that
 * has not run the newer migration yet.
 */
export const SUPERSEDED_FUNCTION_BODY_MD5: Readonly<Record<string, readonly string[]>> = Object.freeze({});

/** The objects that the integrity check accepts as Stratum's. */
export interface IntegrityLists {
  tables: readonly string[];
  functions: readonly string[];
  bodyMd5: Readonly<Record<string, string>>;
  supersededBodyMd5: Readonly<Record<string, readonly string[]>>;
}

/** The objects of a 2.0 schema. */
export const INTEGRITY_LISTS: IntegrityLists = {
  tables: STRATUM_TABLES,
  functions: STRATUM_FUNCTIONS,
  bodyMd5: STRATUM_FUNCTION_BODY_MD5,
  supersededBodyMd5: SUPERSEDED_FUNCTION_BODY_MD5,
};

export interface BootstrapRolesOptions {
  /** The admin login to make a member of the control role. Omit to skip that grant. */
  adminRole?: string;
  /** The application login to limit to the recommended grants. Omit to skip that section. */
  appRole?: string;
  /** The control role. Default `stratum_control`. */
  controlRole?: string;
  /** The schema of the Stratum tables. Default `public`. */
  schema?: string;
}

function quote(name: string): string {
  return `"${name}"`;
}

function literal(name: string): string {
  return `'${name}'`;
}

function sqlArray(names: readonly string[]): string {
  return `ARRAY[${names.map(literal).join(", ")}]`;
}

/**
 * The SQL a database administrator runs to set up the role model, as a
 * superuser, or a role with CREATEROLE that owns the Stratum tables. It is
 * idempotent.
 *
 * - Creates the NOLOGIN control role when it does not exist, and lets it use
 *   and create objects in the schema (it owns the 032 helpers).
 * - With `adminRole`: makes the admin login a member of the control role
 *   (WITH INHERIT TRUE, SET TRUE on PostgreSQL 16 and later), and moves the
 *   Stratum tables and functions that `appRole` owns to it.
 * - Applies the control role to the Stratum objects through
 *   stratum_apply_control_role(), when it exists. It needs a superuser or
 *   the owner of the Stratum tables.
 * - Revokes CREATE on the schema from PUBLIC, and with `appRole` from the
 *   application login, so that only roles granted CREATE by name can add
 *   objects to the schema of the Stratum tables.
 * - With `appRole`: removes the application login from the control role,
 *   revokes its privileges on every Stratum table, and grants it SELECT on
 *   the read-list tables only. This part acts on the tables that exist, so
 *   run it again after a migration that adds a table.
 *
 * The login roles themselves, with their passwords, are yours to create.
 *
 * @throws Error when a name is not a plain lowercase identifier.
 */
export function bootstrapRolesSql(options: BootstrapRolesOptions = {}): string {
  const control = options.controlRole ?? STRATUM_CONTROL_ROLE;
  const schema = options.schema ?? "public";
  assertRoleName(control, "control role");
  assertRoleName(schema, "schema");
  if (options.adminRole !== undefined) assertRoleName(options.adminRole, "admin role");
  if (options.appRole !== undefined) assertRoleName(options.appRole, "app role");

  const parts: string[] = [
    `-- Stratum role model. Run as a superuser, or a role with CREATEROLE that owns the Stratum tables.`,
    `-- Only pg_catalog is on the search path while it runs; every Stratum object is named with its schema.`,
    `SET search_path = pg_catalog, pg_temp;`,
    integrityCheckSql(schema),
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literal(control)}) THEN
    CREATE ROLE ${quote(control)} NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;`,
    `GRANT USAGE, CREATE ON SCHEMA ${quote(schema)} TO ${quote(control)};`,
    `-- Only roles granted CREATE by name may create objects in the schema of the Stratum tables.
REVOKE CREATE ON SCHEMA ${quote(schema)} FROM PUBLIC;`,
  ];

  if (options.adminRole !== undefined) {
    const admin = options.adminRole;
    parts.push(
      `-- The admin login (adminPool) is a member of the control role.
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE 'GRANT ${quote(control)} TO ${quote(admin)} WITH INHERIT TRUE, SET TRUE';
  ELSE
    EXECUTE 'GRANT ${quote(control)} TO ${quote(admin)}';
  END IF;
END $$;`,
    );
    if (options.appRole !== undefined) {
      const app = options.appRole;
      parts.push(
        `-- The admin login owns the Stratum objects the application login owned.
DO $$ DECLARE r record; BEGIN
  FOR r IN
    SELECT c.relname FROM pg_class c
     WHERE c.relnamespace = ${literal(schema)}::regnamespace AND c.relkind IN ('r', 'p')
       AND c.relname = ANY (${sqlArray(STRATUM_TABLES)})
       AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = ${literal(app)})
  LOOP
    EXECUTE format('ALTER TABLE %I.%I OWNER TO %I', ${literal(schema)}, r.relname, ${literal(admin)});
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure AS fn FROM pg_proc p
     WHERE p.pronamespace = ${literal(schema)}::regnamespace
       AND p.proname = ANY (${sqlArray(STRATUM_FUNCTIONS)})
       AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = ${literal(app)})
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.fn, ${literal(admin)});
  END LOOP;
END $$;`,
      );
    }
  }

  parts.push(
    `-- Apply the control role to the Stratum objects, when they exist.
DO $$ BEGIN
  IF to_regprocedure('${quote(schema)}.stratum_apply_control_role(text, text)') IS NOT NULL THEN
    PERFORM ${quote(schema)}.stratum_apply_control_role(${literal(control)}, ${literal(schema)});
  END IF;
END $$;`,
  );

  if (options.appRole !== undefined) {
    const app = options.appRole;
    parts.push(
      `-- The application login: not a member of the control role, SELECT on the read list only.
DO $$ DECLARE t text; BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m
              WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = ${literal(control)})
                AND m.member = (SELECT oid FROM pg_roles WHERE rolname = ${literal(app)})) THEN
    EXECUTE 'REVOKE ${quote(control)} FROM ${quote(app)}';
  END IF;
  FOREACH t IN ARRAY ${sqlArray(STRATUM_TABLES)} LOOP
    IF to_regclass(format('%I.%I', ${literal(schema)}, t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON %I.%I FROM %I', ${literal(schema)}, t, ${literal(app)});
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ${sqlArray(APP_READ_TABLES)} LOOP
    IF to_regclass(format('%I.%I', ${literal(schema)}, t)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON %I.%I TO %I', ${literal(schema)}, t, ${literal(app)});
    END IF;
  END LOOP;
END $$;`,
      `GRANT USAGE ON SCHEMA ${quote(schema)} TO ${quote(app)};`,
      `REVOKE CREATE ON SCHEMA ${quote(schema)} FROM ${quote(app)};`,
    );
  }

  parts.push("RESET search_path;");
  return `${parts.join("\n")}\n`;
}

/**
 * The PL/pgSQL statements of the integrity check: they collect, in
 * v_problems (text[]), the objects of the schema v_ns (oid) that the Stratum
 * migrations did not put there. Whoever owned the Stratum tables before
 * (often the application login) could have attached them, and they would run
 * with the rights of whoever writes to the tables later: the admin login, the
 * migrating role, or a superuser. They check, in that schema:
 *
 * - every Stratum relation (STRATUM_TABLES, _migrations included) is a table;
 * - no rule is attached to one of them;
 * - every trigger calls a Stratum function;
 * - policies, column defaults, constraints, triggers and indexes of them
 *   call only functions and operators of pg_catalog, of an extension, or of
 *   Stratum;
 * - every column has a type of pg_catalog or of an extension;
 * - the schema holds no operator, and no function or aggregate named like a
 *   function of pg_catalog or of an extension, other than those of
 *   extensions and of Stratum. Such an object can be chosen in place of the
 *   built-in one by a query that has the schema on its search path;
 * - the Stratum functions that stratum_apply_control_role() does not
 *   re-create have the bodies the migrations give them, and
 *   stratum_apply_control_role() itself is SECURITY INVOKER with its pinned
 *   search_path.
 *
 * They expect the variables v_ns oid, v_tables text[], v_functions text[],
 * v_problems text[] and r record, and run with search_path = pg_catalog,
 * pg_temp. bootstrapRolesSql() raises when they find anything. The newest
 * migration that applies the control role renders the same statements (a unit
 * test keeps them identical) and then warns and leaves it unapplied.
 */
export function integrityChecksPlpgsql(lists: IntegrityLists = INTEGRITY_LISTS): string {
  const bodies = Object.entries(lists.bodyMd5)
    .map(([name, md5]) => `(${literal(name)}, ${sqlArray([md5, ...(lists.supersededBodyMd5[name] ?? [])])})`)
    .join(", ");
  return `  v_tables := ${sqlArray(lists.tables)};
  v_functions := ${sqlArray(lists.functions)};
  v_problems := '{}';
  FOR r IN
    SELECT c.relname, c.relkind FROM pg_class c
     WHERE c.relnamespace = v_ns AND c.relname = ANY (v_tables) AND c.relkind NOT IN ('r', 'p')
  LOOP
    v_problems := v_problems || format('%I is not a table (relkind %s)', r.relname, r.relkind);
  END LOOP;
  FOR r IN
    SELECT c.relname, w.rulename FROM pg_rewrite w JOIN pg_class c ON c.oid = w.ev_class
     WHERE c.relnamespace = v_ns AND c.relname = ANY (v_tables)
  LOOP
    v_problems := v_problems || format('rule %I on %I', r.rulename, r.relname);
  END LOOP;
  FOR r IN
    SELECT c.relname, t.tgname, t.tgfoid::regprocedure::text AS fn FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE NOT t.tgisinternal AND c.relnamespace = v_ns AND c.relname = ANY (v_tables)
       AND NOT (p.pronamespace = v_ns AND p.proname = ANY (v_functions))
  LOOP
    v_problems := v_problems || format('trigger %I on %I calls %s', r.tgname, r.relname, r.fn);
  END LOOP;
  FOR r IN
    WITH t AS (
      SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace = v_ns AND c.relname = ANY (v_tables)
    ), o AS (
      SELECT 'pg_policy'::regclass AS classid, x.oid AS objid, t.relname, 'policy ' || quote_ident(x.polname) AS what
        FROM pg_policy x JOIN t ON t.oid = x.polrelid
      UNION ALL
      SELECT 'pg_attrdef'::regclass, x.oid, t.relname, 'column default' FROM pg_attrdef x JOIN t ON t.oid = x.adrelid
      UNION ALL
      SELECT 'pg_constraint'::regclass, x.oid, t.relname, 'constraint ' || quote_ident(x.conname)
        FROM pg_constraint x JOIN t ON t.oid = x.conrelid
      UNION ALL
      SELECT 'pg_trigger'::regclass, x.oid, t.relname, 'trigger ' || quote_ident(x.tgname)
        FROM pg_trigger x JOIN t ON t.oid = x.tgrelid WHERE NOT x.tgisinternal
      UNION ALL
      SELECT 'pg_class'::regclass, x.indexrelid, t.relname, 'index ' || quote_ident(x.indexrelid::regclass::text)
        FROM pg_index x JOIN t ON t.oid = x.indrelid
    )
    SELECT DISTINCT o.relname, o.what,
           CASE WHEN d.refclassid = 'pg_proc'::regclass THEN 'function ' || d.refobjid::regprocedure::text
                ELSE 'operator ' || d.refobjid::regoperator::text END AS ref
      FROM o JOIN pg_depend d ON d.classid = o.classid AND d.objid = o.objid
      LEFT JOIN pg_proc p ON d.refclassid = 'pg_proc'::regclass AND p.oid = d.refobjid
      LEFT JOIN pg_operator op ON d.refclassid = 'pg_operator'::regclass AND op.oid = d.refobjid
     WHERE d.refclassid IN ('pg_proc'::regclass, 'pg_operator'::regclass)
       AND coalesce(p.pronamespace, op.oprnamespace) <> 'pg_catalog'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_depend e
                        WHERE e.classid = d.refclassid AND e.objid = d.refobjid AND e.deptype = 'e')
       AND NOT (p.pronamespace = v_ns AND p.proname = ANY (v_functions))
  LOOP
    v_problems := v_problems || format('%s on %I uses %s', r.what, r.relname, r.ref);
  END LOOP;
  FOR r IN
    SELECT c.relname, a.attname, a.atttypid::regtype::text AS typ FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type ty ON ty.oid = a.atttypid
     WHERE c.relnamespace = v_ns AND c.relname = ANY (v_tables) AND a.attnum > 0 AND NOT a.attisdropped
       AND ty.typnamespace <> 'pg_catalog'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_depend e
                        WHERE e.classid = 'pg_type'::regclass AND e.deptype = 'e'
                          AND e.objid IN (ty.oid, ty.typelem))
  LOOP
    v_problems := v_problems || format('column %I.%I has type %s', r.relname, r.attname, r.typ);
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
     WHERE p.pronamespace = v_ns AND NOT (p.proname = ANY (v_functions))
       AND NOT EXISTS (SELECT 1 FROM pg_depend e
                        WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid AND e.deptype = 'e')
       AND EXISTS (SELECT 1 FROM pg_proc q
                    WHERE q.proname = p.proname AND q.oid <> p.oid
                      AND (q.pronamespace = 'pg_catalog'::regnamespace
                           OR EXISTS (SELECT 1 FROM pg_depend e
                                       WHERE e.classid = 'pg_proc'::regclass AND e.objid = q.oid AND e.deptype = 'e')))
  LOOP
    v_problems := v_problems || format('function %s in the schema has the name of a built-in or extension function', r.fn);
  END LOOP;
  FOR r IN
    SELECT o.oid::regoperator::text AS op FROM pg_operator o
     WHERE o.oprnamespace = v_ns
       AND NOT EXISTS (SELECT 1 FROM pg_depend e
                        WHERE e.classid = 'pg_operator'::regclass AND e.objid = o.oid AND e.deptype = 'e')
  LOOP
    v_problems := v_problems || format('operator %s in the schema', r.op);
  END LOOP;
  FOR r IN
    SELECT f.name, p.oid IS NOT NULL AS present, md5(p.prosrc) = ANY (f.md5) AS same_body, p.proconfig, p.prosecdef
      FROM (VALUES ${bodies}) AS f(name, md5)
      LEFT JOIN pg_proc p ON p.pronamespace = v_ns AND p.proname = f.name
  LOOP
    IF r.present AND NOT r.same_body THEN
      v_problems := v_problems || format('function %I has a body the migrations did not give it', r.name);
    ELSIF r.present AND r.proconfig IS NOT NULL AND r.proconfig <> ARRAY['search_path=pg_catalog, pg_temp'] THEN
      v_problems := v_problems || format('function %I has settings %s', r.name, r.proconfig::text);
    ELSIF r.present AND r.name = 'stratum_apply_control_role' AND (r.prosecdef OR r.proconfig IS NULL) THEN
      v_problems := v_problems || 'function stratum_apply_control_role is not SECURITY INVOKER with its pinned search_path';
    END IF;
  END LOOP;`;
}

/**
 * A DO block that stops the bootstrap when the Stratum tables carry code that
 * the migrations did not put there; see {@link integrityChecksPlpgsql}.
 */
function integrityCheckSql(schema: string): string {
  return `-- Refuse to continue when the Stratum tables carry code the migrations did not put there.
DO $$
DECLARE
  v_ns oid := to_regnamespace(${literal(quote(schema))});
  v_tables text[];
  v_functions text[];
  v_problems text[];
  r record;
BEGIN
  IF v_ns IS NULL THEN
    RETURN;
  END IF;
${integrityChecksPlpgsql()}
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION E'The Stratum tables in schema % carry objects the Stratum migrations did not create:\n  %\nSuch objects run with the rights of whoever writes to the tables. Remove them (or restore the Stratum functions from the migrations), then run this again.',
      ${literal(schema)}, array_to_string(v_problems, E'\n  ')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;`;
}

/*
 * Every catalog query below runs with the search path pinned to pg_catalog
 * (pinnedQuery), because the logins that run them (a superuser, the admin
 * login) must not resolve functions or operators that other roles created in
 * a schema on their search path. Stratum's own tables are named with the
 * schema that schemaOfTable() finds through the caller's search path.
 */

/** The stratum_control_plane policies of the Stratum tables of one schema. */
const CONTROL_POLICIES = `pg_policies p WHERE p.policyname = 'stratum_control_plane'
        AND p.schemaname = $1::text AND p.tablename = ANY ($2::text[])`;

/**
 * The control role the database uses: the role of its stratum_control_plane
 * policies, or null before the control role is applied.
 */
async function databaseControlRole(pool: pg.Pool, schema: string | null): Promise<string | null> {
  if (schema === null) return null;
  const res = await pinnedQuery<{ role: string }>(
    pool,
    `SELECT DISTINCT r::text AS role FROM (SELECT p.roles FROM ${CONTROL_POLICIES}) c, unnest(c.roles) r`,
    [schema, [...STRATUM_TABLES]],
  );
  return res.rows.length === 1 ? res.rows[0].role : null;
}

/**
 * The login whose roles are checked: the login of `pool`, or the role named
 * `role`, read through `pool` (any login that can read the catalog).
 */
interface RoleSubject {
  pool: pg.Pool;
  role?: string;
}

/** What the check of the admin login found. */
interface AdminRole {
  /** The login that was checked, or null when it does not exist. */
  login: string | null;
  /** Why it cannot act as the control plane. Empty when it can. */
  issues: string[];
  /** Attributes of the control role that are wider than the role model needs. */
  controlIssues: string[];
}

/**
 * Why the admin login cannot act as the control plane. BYPASSRLS is not
 * enough: the Stratum triggers let only a member of the control role change
 * the tree columns. It also reports a control role with SUPERUSER or
 * BYPASSRLS, which every member can take with SET ROLE.
 */
async function adminRoleIssues(subject: RoleSubject, control: string): Promise<AdminRole> {
  const res = await pinnedQuery<{
    me: string;
    rolsuper: boolean;
    pg16: boolean;
    exists: boolean;
    usage: boolean | null;
    elevated: boolean | null;
  }>(
    subject.pool,
    `SELECT r.rolname::text AS me, r.rolsuper,
            current_setting('server_version_num')::int >= 160000 AS pg16,
            EXISTS (SELECT 1 FROM pg_roles c WHERE c.rolname = $1) AS exists,
            (SELECT pg_has_role(r.oid, c.oid, 'USAGE') FROM pg_roles c WHERE c.rolname = $1) AS usage,
            (SELECT c.rolsuper OR c.rolbypassrls FROM pg_roles c WHERE c.rolname = $1) AS elevated
       FROM pg_roles r WHERE r.rolname = COALESCE($2::text, current_user)`,
    [control, subject.role ?? null],
  );
  const row = res.rows[0];
  if (!row) return { login: null, issues: [`the admin role "${subject.role}" does not exist`], controlIssues: [] };
  const found = (issues: string[]): AdminRole => ({
    login: row.me,
    issues,
    controlIssues: row.elevated
      ? [
          `the control role "${control}" is a superuser or has BYPASSRLS; run: ` +
            `ALTER ROLE ${quote(control)} NOSUPERUSER NOBYPASSRLS;`,
        ]
      : [],
  });
  if (row.rolsuper || row.usage) return found([]);
  if (!row.exists) return found([`the control role "${control}" does not exist; run the Stratum migrations`]);
  return found([
    `the admin role "${row.me}" is not a member of the control role "${control}" with INHERIT; run: ` +
      `GRANT ${quote(control)} TO ${quoteIdentifier(row.me)}${row.pg16 ? " WITH INHERIT TRUE, SET TRUE" : ""};`,
  ]);
}

/**
 * Return why the login of `pool` cannot act as the control plane, with the
 * statement that repairs it. Empty when it can.
 */
export async function adminLoginIssues(pool: pg.Pool, controlRole: string): Promise<string[]> {
  return (await adminRoleIssues({ pool }, controlRole)).issues;
}

/**
 * The one definition of a safe application login: why this login is not
 * limited to the application's share, or nothing when it is. Each problem is
 * an error with enforceRls, and a failure of `stratum doctor` and `health`.
 *
 * Rights count for the login and for each role it can take with SET ROLE. A
 * membership of PostgreSQL 16 with SET FALSE, INHERIT FALSE and no ADMIN
 * OPTION passes on no attribute and no privilege. Membership in the control
 * role and ownership count for each membership, also for that one.
 *
 * `schema` is the schema of the Stratum tables, or null when there is none. The caller finds it with the admin
 * login, because the search path of the application login need not have it.
 */
async function appRoleIssues(
  subject: RoleSubject,
  control: string,
  adminLogin: string | null,
  schema: string | null,
): Promise<string[]> {
  const res = await pinnedQuery<{
    me: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    member: boolean | null;
    elevated: string[] | null;
    triggers: string[] | null;
    owned: string[] | null;
    writable: string[] | null;
    credential_reads: string[] | null;
    owned_functions: string[] | null;
    owned_schema: string | null;
    create_schema: string | null;
    rolreplication: boolean;
    replication: string[] | null;
    server_files: string[] | null;
  }>(
    subject.pool,
    `WITH s AS (
       SELECT n.oid FROM pg_namespace n WHERE n.nspname = $6::text
     ), t AS (
       SELECT c.oid, c.relname, c.relowner FROM pg_class c
        WHERE c.relkind IN ('r', 'p') AND c.relname = ANY ($2::text[])
          AND c.relnamespace = (SELECT oid FROM s)
     ), r AS (
       SELECT oid, rolname, rolsuper, rolbypassrls, rolreplication FROM pg_roles
        WHERE rolname = COALESCE($5::text, current_user)
     ), reach AS (
       -- The login, and each role whose rights it can take. Before
       -- PostgreSQL 16 every membership permits SET ROLE.
       SELECT x.oid, x.rolname::text AS name, x.rolsuper OR x.rolbypassrls AS elevated, x.rolreplication
         FROM pg_roles x, r
        WHERE x.oid = r.oid
           OR pg_has_role(r.oid, x.oid, CASE WHEN current_setting('server_version_num')::int >= 160000
                                              THEN 'SET' ELSE 'MEMBER' END)
           OR pg_has_role(r.oid, x.oid, 'MEMBER WITH ADMIN OPTION')
     )
     SELECT r.rolname::text AS me, r.rolsuper, r.rolbypassrls, r.rolreplication,
            (SELECT array_agg(reach.name ORDER BY reach.name) FROM reach
              WHERE reach.rolreplication AND reach.oid <> r.oid) AS replication,
            -- The login, or a role it can take, has the rights of the role.
            (SELECT array_agg(f.rolname::text ORDER BY f.rolname) FROM pg_roles f
              WHERE f.rolname = ANY ($7::text[])
                AND EXISTS (SELECT 1 FROM reach WHERE pg_has_role(reach.oid, f.oid, 'USAGE'))) AS server_files,
            (SELECT pg_has_role(r.oid, c.oid, 'MEMBER') FROM pg_roles c WHERE c.rolname = $1) AS member,
            (SELECT array_agg(reach.name ORDER BY reach.name) FROM reach
              WHERE reach.elevated AND reach.oid <> r.oid) AS elevated,
            (SELECT array_agg(t.relname::text ORDER BY t.relname) FROM t
              WHERE pg_has_role(r.oid, t.relowner, 'MEMBER')) AS owned,
            -- A column privilege counts as the privilege on the table.
            (SELECT array_agg(t.relname::text ORDER BY t.relname) FROM t
              WHERE EXISTS (SELECT 1 FROM reach WHERE has_any_column_privilege(reach.oid, t.oid, 'INSERT, UPDATE')
                               OR has_table_privilege(reach.oid, t.oid, 'DELETE, TRUNCATE'))) AS writable,
            (SELECT array_agg(t.relname::text ORDER BY t.relname) FROM t
              WHERE t.relname = ANY ($3::text[])
                AND EXISTS (SELECT 1 FROM reach WHERE has_any_column_privilege(reach.oid, t.oid, 'SELECT'))) AS credential_reads,
            (SELECT array_agg(t.relname::text ORDER BY t.relname) FROM t
              WHERE EXISTS (SELECT 1 FROM reach WHERE has_table_privilege(reach.oid, t.oid, 'TRIGGER'))) AS triggers,
            (SELECT array_agg(DISTINCT p.proname::text) FROM pg_proc p
              WHERE pg_has_role(r.oid, p.proowner, 'MEMBER') AND p.proname = ANY ($4::text[])
                AND p.pronamespace = (SELECT oid FROM s)) AS owned_functions,
            -- The owner of the schema can drop and re-create any table in it.
            -- On PostgreSQL 15 and later, public belongs to pg_database_owner,
            -- so the owner of the database owns it.
            (SELECT n.nspname::text FROM pg_namespace n
              WHERE n.oid = (SELECT oid FROM s)
                AND pg_has_role(r.oid, n.nspowner, 'MEMBER')) AS owned_schema,
            -- A role that can create objects in the schema can add functions
            -- and operators that queries with the schema on their path use.
            (SELECT n.nspname::text FROM pg_namespace n
              WHERE n.oid = (SELECT oid FROM s)
                AND EXISTS (SELECT 1 FROM reach WHERE has_schema_privilege(reach.oid, n.oid, 'CREATE'))) AS create_schema
       FROM r`,
    [control, [...STRATUM_TABLES], CREDENTIAL_TABLES, STRATUM_FUNCTIONS, subject.role ?? null, schema, SERVER_FILE_ROLES],
  );
  const row = res.rows[0];
  if (!row) return subject.role === undefined ? [] : [`the app role "${subject.role}" does not exist`];
  const issues: string[] = [];
  const who = `the app role "${row.me}"`;
  if (row.rolsuper) issues.push(`${who} is a superuser`);
  if (row.rolbypassrls) issues.push(`${who} has BYPASSRLS`);
  if (!row.rolsuper && row.elevated?.length) {
    issues.push(`${who} can use a role that is a superuser or has BYPASSRLS: ${row.elevated.join(", ")}`);
  }
  if (!row.rolsuper && row.rolreplication) issues.push(`${who} has REPLICATION`);
  if (!row.rolsuper && row.replication?.length) {
    issues.push(`${who} can use a role with REPLICATION: ${row.replication.join(", ")}`);
  }
  if (!row.rolsuper && row.server_files?.length) {
    issues.push(`${who} has the server file access of: ${row.server_files.join(", ")}`);
  }
  if (row.member && !row.rolsuper) issues.push(`${who} is a member of the control role "${control}"`);
  if (row.me === adminLogin) issues.push(`${who} is the same login as the admin login`);
  if (!row.rolsuper && row.owned?.length) issues.push(`${who} owns Stratum tables: ${row.owned.join(", ")}`);
  if (!row.rolsuper && row.owned_functions?.length) {
    issues.push(`${who} owns Stratum functions: ${row.owned_functions.join(", ")}`);
  }
  if (!row.rolsuper && row.owned_schema) {
    issues.push(`${who} owns the schema "${row.owned_schema}" of the Stratum tables (directly or as the database owner)`);
  }
  if (!row.rolsuper && !row.owned_schema && row.create_schema) {
    issues.push(`${who} can create objects in the schema "${row.create_schema}" of the Stratum tables`);
  }
  if (!row.rolsuper && row.writable?.length) issues.push(`${who} can write Stratum tables: ${row.writable.join(", ")}`);
  if (!row.rolsuper && row.credential_reads?.length) {
    issues.push(`${who} can read credential tables: ${row.credential_reads.join(", ")}`);
  }
  if (!row.rolsuper && row.triggers?.length) {
    issues.push(`${who} can create triggers on Stratum tables: ${row.triggers.join(", ")}`);
  }
  return issues;
}

/** The search_path of the admin login: the session's for a pool, else the role's default in this database. */
async function adminSearchPath(admin: RoleSubject): Promise<{ me: string; path: string } | null> {
  if (admin.role === undefined) {
    // Unpinned, so it reads the path the admin login's sessions use.
    const res = await admin.pool.query<{ me: string; path: string }>(
      "SELECT current_user::text AS me, pg_catalog.current_setting('search_path') AS path",
    );
    return res.rows[0] ?? null;
  }
  // As PostgreSQL applies them: role in database, role, database, then the default.
  const res = await pinnedQuery<{ me: string; path: string }>(
    admin.pool,
    `WITH cfg AS (
       SELECT s.setrole, s.setdatabase, substr(c, 13) AS path
         FROM pg_db_role_setting s, unnest(s.setconfig) c WHERE c LIKE 'search_path=%'
     )
     SELECT r.rolname::text AS me, COALESCE(
              (SELECT path FROM cfg WHERE setrole = r.oid AND setdatabase = d.oid),
              (SELECT path FROM cfg WHERE setrole = r.oid AND setdatabase = 0),
              (SELECT path FROM cfg WHERE setrole = 0 AND setdatabase = d.oid),
              (SELECT boot_val FROM pg_settings WHERE name = 'search_path')) AS path
       FROM pg_roles r, pg_database d WHERE r.rolname = $1::text AND d.datname = current_database()`,
    [admin.role],
  );
  return res.rows[0] ?? null;
}

/**
 * Why a schema the application login creates could shadow the Stratum schema
 * on the admin login's search path, or null when it cannot: the application
 * login can create schemas in the database and the admin login's path starts
 * from "$user", so a schema named after the admin login would come first.
 */
async function searchPathShadowIssue(app: RoleSubject, admin: RoleSubject): Promise<string | null> {
  const res = await pinnedQuery<{ me: string; su: boolean; can_create: boolean; db: string }>(
    app.pool,
    `SELECT r.rolname::text AS me, r.rolsuper AS su, has_database_privilege(r.oid, d.oid, 'CREATE') AS can_create,
            d.datname::text AS db
       FROM pg_roles r, pg_database d
      WHERE r.rolname = COALESCE($1::text, current_user) AND d.datname = current_database()`,
    [app.role ?? null],
  );
  const row = res.rows[0];
  if (!row || row.su || !row.can_create) return null;
  const adminPath = await adminSearchPath(admin);
  if (!adminPath || !adminPath.path.includes("$user")) return null;
  return (
    `the app role "${row.me}" can create schemas in the database "${row.db}", and the search_path of the admin ` +
    `login "${adminPath.me}" (${adminPath.path}) contains "$user", so a schema named after the admin login would ` +
    `come first on it. Set the admin login's path (ALTER ROLE ${quoteIdentifier(adminPath.me)} IN DATABASE ` +
    `${quoteIdentifier(row.db)} SET search_path = <Stratum schema>) or REVOKE CREATE ON DATABASE ` +
    `${quoteIdentifier(row.db)} FROM ${quoteIdentifier(row.me)}`
  );
}

/** The login of `pool`. */
export async function currentLogin(pool: pg.Pool): Promise<string> {
  const res = await pinnedQuery<{ me: string }>(pool, "SELECT current_user::text AS me");
  return res.rows[0].me;
}

/**
 * The roles, other than superusers, that are members of `control`, directly
 * or through another role, with whether each can log in.
 */
async function controlRoleMembers(pool: pg.Pool, control: string): Promise<{ role: string; login: boolean }[]> {
  const res = await pinnedQuery<{ role: string; login: boolean }>(
    pool,
    `SELECT r.rolname::text AS role, r.rolcanlogin AS login FROM pg_roles r, pg_roles c
      WHERE c.rolname = $1 AND r.oid <> c.oid AND NOT r.rolsuper AND pg_has_role(r.oid, c.oid, 'MEMBER')
      ORDER BY r.rolname`,
    [control],
  );
  return res.rows;
}

/** Whether a stratum_control_plane policy exists on a Stratum table of `schema`. */
async function controlPlanePolicyExists(pool: pg.Pool, schema: string | null): Promise<boolean> {
  if (schema === null) return false;
  const res = await pinnedQuery<{ active: boolean }>(
    pool,
    `SELECT EXISTS (SELECT 1 FROM ${CONTROL_POLICIES}) AS active`,
    [schema, [...STRATUM_TABLES]],
  );
  return res.rows[0]?.active === true;
}

/**
 * Whether the schema of `tenants` has stratum_apply_control_role(), which
 * each schema with the control role model has. The catalog is readable by each login.
 */
async function hasControlRoleModel(pool: pg.Pool): Promise<boolean> {
  const schema = await schemaOfTable(pool);
  if (schema === null) return false;
  const res = await pinnedQuery<{ found: boolean }>(
    pool,
    `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                     WHERE n.nspname = $1::text AND p.proname = 'stratum_apply_control_role') AS found`,
    [schema],
  );
  return res.rows[0]?.found === true;
}

export interface RoleModelCheckOptions {
  /** The library's admin pool. */
  adminPool: pg.Pool;
  appPool: pg.Pool;
  /** The configured control role, or undefined to use the database's. */
  controlRole?: string;
  /** Throw, instead of warn, when the application role is misconfigured. */
  strict: boolean;
  logger: StratumLogger;
}

/**
 * Reports whether the hardening of the control role is active, and checks the
 * admin and application logins against the role model, warning about each
 * problem. With `strict`, a misconfigured application login throws instead,
 * also while the control role is not applied. It warns when a schema the
 * application login can create would come first on the admin login's search
 * path.
 */
export async function checkRoleModel(options: RoleModelCheckOptions): Promise<void> {
  const { adminPool, appPool, logger } = options;

  const shadow = await searchPathShadowIssue({ pool: appPool }, { pool: adminPool });
  if (shadow !== null) logger.warn(`[stratum] ${shadow}.`);

  const schema = await schemaOfTable(adminPool);
  const inactive = schema !== null && !(await controlPlanePolicyExists(adminPool, schema));
  if (inactive) {
    logger.warn(
      "Stratum control-role hardening is not active: the control role is not applied to the Stratum tables. " +
        "Run the SQL from bootstrapRolesSql() as a superuser " +
        "(or `stratum db roles`) to activate it.",
    );
  }

  const control = options.controlRole ?? (await databaseControlRole(adminPool, schema)) ?? STRATUM_CONTROL_ROLE;
  const admin = await adminRoleIssues({ pool: adminPool }, control);
  // Before the control role is applied, the admin login has nothing to be a member of.
  for (const issue of inactive ? [] : admin.issues) {
    logger.warn(`adminPool: ${issue}`, { control_role: control });
  }
  for (const issue of admin.controlIssues) logger.warn(`[stratum] ${issue}`, { control_role: control });

  const appIssues = await appRoleIssues({ pool: appPool }, control, admin.login, schema);
  if (appIssues.length > 0) {
    const message =
      `[stratum] pool: ${appIssues.join("; ")}. The application role should be limited to SELECT on ` +
      `the Stratum read-list tables; bootstrapRolesSql() prints the grants. ` +
      `See https://docs.stratum-hq.org/guides/hardening-roles/`;
    if (options.strict) throw new Error(message);
    logger.warn(message, { control_role: control });
  }
}

/** What {@link inspectRoleModel} found. */
export interface RoleModelReport {
  /** Whether the schema has the control role model. */
  migrated: boolean;
  /** Whether the control role is applied: stratum_control_plane policies exist. */
  hardeningActive: boolean;
  /** The control role checked against: the option, else the database's, else the default. */
  controlRole: string;
  /** Problems with the admin login, or null when no adminPool was given. */
  adminIssues: string[] | null;
  /** Attributes of the control role that are wider than the role model needs. */
  controlRoleIssues: string[];
  /**
   * Why the application login is not limited to the application's share, or
   * null when no appPool was given. Each entry is an error with enforceRls.
   */
  appIssues: string[] | null;
  /**
   * The roles, other than superusers, that are members of the control role,
   * directly or through another role. Only the library's admin login (and
   * roles you chose to give the control plane's rights) should be listed.
   */
  controlMembers: { role: string; login: boolean }[];
  /** The admin login that was checked, or null when none was given. */
  adminLogin: string | null;
  /**
   * Why a schema the application login can create would come first on the
   * admin login's search path ("$user"), or null when it would not or when
   * either login was not given.
   */
  searchPathIssue: string | null;
}

export interface InspectRoleModelOptions {
  /** A pool that logs in as the application login, which is checked. */
  appPool?: pg.Pool;
  /** A pool that logs in as the admin login, which is checked. */
  adminPool?: pg.Pool;
  /**
   * A pool to read the catalog through when the logins are given by name
   * (`appRole`, `adminRole`), for example a superuser's.
   */
  pool?: pg.Pool;
  /** Check this application role by name, through `pool`, instead of the login of `appPool`. */
  appRole?: string;
  /** Check this admin role by name, through `pool`, instead of the login of `adminPool`. */
  adminRole?: string;
  /** The control role. Default: the database's, else `stratum_control`. */
  controlRole?: string;
}

/**
 * Checks the logins of a database against the role model of the control role,
 * without logging or throwing. `stratum health`, `stratum doctor` and
 * `stratum db roles` use it; Stratum.initialize() applies the same checks.
 */
export async function inspectRoleModel(options: InspectRoleModelOptions): Promise<RoleModelReport> {
  const { appPool, adminPool } = options;
  const pool = options.pool ?? adminPool ?? appPool;
  if (!pool) throw new Error("[stratum] inspectRoleModel needs pool, appPool or adminPool");
  if (options.controlRole !== undefined) assertRoleName(options.controlRole, "control role");
  const appSubject: RoleSubject | undefined =
    options.appRole !== undefined ? { pool, role: options.appRole } : appPool ? { pool: appPool } : undefined;
  const adminSubject: RoleSubject | undefined =
    options.adminRole !== undefined ? { pool, role: options.adminRole } : adminPool ? { pool: adminPool } : undefined;

  const migrated = await hasControlRoleModel(pool);
  const schema = await schemaOfTable(pool);
  const hardeningActive = await controlPlanePolicyExists(pool, schema);
  const control = options.controlRole ?? (await databaseControlRole(pool, schema)) ?? STRATUM_CONTROL_ROLE;
  const admin = adminSubject ? await adminRoleIssues(adminSubject, control) : null;
  const adminLogin = options.adminRole ?? admin?.login ?? null;
  // The control role's own attributes need no admin login to be read.
  const controlIssues = (admin ?? (await adminRoleIssues({ pool }, control))).controlIssues;

  return {
    migrated,
    hardeningActive,
    controlRole: control,
    adminIssues: admin?.issues ?? null,
    controlRoleIssues: controlIssues,
    appIssues: appSubject ? await appRoleIssues(appSubject, control, adminLogin, schema) : null,
    controlMembers: await controlRoleMembers(pool, control),
    adminLogin,
    searchPathIssue: appSubject && adminSubject ? await searchPathShadowIssue(appSubject, adminSubject) : null,
  };
}

let warnedLegacyKeyHash = false;

/** Warns once per process that an API key with a legacy SHA-256 hash authenticated. */
export function warnLegacyKeyHash(logger: StratumLogger): void {
  if (warnedLegacyKeyHash) return;
  warnedLegacyKeyHash = true;
  logger.warn(
    "An API key with a legacy SHA-256 hash (version 1) authenticated because allowLegacyKeyHashes is true; " +
      "it was re-hashed with HMAC. Rotate the legacy keys that are not used, then remove the option.",
  );
}

let warnedLegacyKeyHashRefused = false;

/** Warns once per process that an API key with a legacy SHA-256 hash was refused. */
export function warnLegacyKeyHashRefused(logger: StratumLogger): void {
  if (warnedLegacyKeyHashRefused) return;
  warnedLegacyKeyHashRefused = true;
  logger.warn(
    "Refused an API key with a legacy SHA-256 hash (version 1), because allowLegacyKeyHashes is false and " +
      "STRATUM_API_KEY_HMAC_SECRET is set. Rotate the key, or set allowLegacyKeyHashes: true " +
      "(STRATUM_ALLOW_LEGACY_KEY_HASHES=true for the control plane).",
  );
}

