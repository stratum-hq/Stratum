import pg from "pg";

/**
 * Reads the schema of one database from the PostgreSQL catalogs, so that two
 * databases on one server can be compared.
 *
 * Each entry describes one object. No entry holds the position of a column,
 * because a column that a migration adds goes to the end of its table.
 */

// The objects of an extension come from the server, not from a migration.
const notFromExtension = (catalog: string, oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = '${catalog}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`;

const userSchema = (nsp: string): string => `${nsp}.nspname !~ '^pg_' AND ${nsp}.nspname <> 'information_schema'`;

/** The entries of an ACL as text, in a stable order. */
const grants = (acl: string): string =>
  `(SELECT string_agg(g, ', ' ORDER BY g) FROM (
      SELECT format('%s %s by %s%s',
        CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
        a.privilege_type, pg_get_userbyid(a.grantor),
        CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END) AS g
      FROM aclexplode(${acl}) a) entries)`;

const RELATIONS = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`;

const QUERIES: Record<string, string> = {
  extension: `SELECT e.extname AS name, n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,
  schema: `SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner,
      ${grants("coalesce(n.nspacl, acldefault('n', n.nspowner))")} AS grants
    FROM pg_namespace n WHERE ${userSchema("n")}`,
  relation: `SELECT c.oid::regclass::text AS name, c.relkind AS kind, c.relpersistence AS persistence,
      pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
      c.reloptions AS options, c.relreplident AS replica_identity,
      CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END AS view,
      ${grants("coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END::\"char\", c.relowner))")} AS grants
    FROM ${RELATIONS}
    WHERE ${userSchema("n")} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND ${notFromExtension("pg_class", "c.oid")}`,
  column: `SELECT c.oid::regclass::text AS relation, a.attname AS name,
      format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
      pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity AS identity, a.attgenerated AS generated,
      coll.collname AS collation, ${grants("a.attacl")} AS grants
    FROM ${RELATIONS}
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      LEFT JOIN pg_collation coll ON coll.oid = a.attcollation
    WHERE ${userSchema("n")} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND ${notFromExtension("pg_class", "c.oid")}`,
  sequence: `SELECT c.oid::regclass::text AS name, format_type(s.seqtypid, NULL) AS type,
      s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
    FROM pg_sequence s JOIN ${RELATIONS} ON c.oid = s.seqrelid
    WHERE ${userSchema("n")}`,
  constraint: `SELECT c.oid::regclass::text AS relation, k.conname AS name,
      pg_get_constraintdef(k.oid) AS definition, k.convalidated AS validated
    FROM pg_constraint k JOIN ${RELATIONS} ON c.oid = k.conrelid
    WHERE ${userSchema("n")} AND ${notFromExtension("pg_class", "c.oid")}`,
  index: `SELECT c.oid::regclass::text AS relation, pg_get_indexdef(i.indexrelid) AS definition,
      i.indisvalid AS valid
    FROM pg_index i JOIN ${RELATIONS} ON c.oid = i.indrelid
    WHERE ${userSchema("n")} AND ${notFromExtension("pg_class", "c.oid")}`,
  policy: `SELECT schemaname AS schema, tablename AS relation, policyname AS name, permissive,
      (SELECT array_agg(r ORDER BY r) FROM unnest(roles) r)::text AS roles, cmd, qual, with_check
    FROM pg_policies`,
  function: `SELECT p.oid::regprocedure::text AS name, pg_get_userbyid(p.proowner) AS owner,
      pg_get_functiondef(p.oid) AS definition,
      ${grants("coalesce(p.proacl, acldefault('f', p.proowner))")} AS grants
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${userSchema("n")} AND p.prokind IN ('f', 'p') AND ${notFromExtension("pg_proc", "p.oid")}`,
  trigger: `SELECT c.oid::regclass::text AS relation, pg_get_triggerdef(t.oid) AS definition,
      t.tgenabled AS enabled
    FROM pg_trigger t JOIN ${RELATIONS} ON c.oid = t.tgrelid
    WHERE ${userSchema("n")} AND NOT t.tgisinternal`,
  type: `SELECT t.oid::regtype::text AS name, t.typtype AS kind, pg_get_userbyid(t.typowner) AS owner,
      (SELECT array_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid)::text AS labels
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${userSchema("n")} AND t.typtype IN ('e', 'd', 'r') AND ${notFromExtension("pg_type", "t.oid")}`,
  // An object of the server has an OID below 16384.
  comment: `SELECT pg_describe_object(d.classoid, d.objoid, d.objsubid) AS object, d.description
    FROM pg_description d
    WHERE d.objoid >= 16384 AND d.classoid <> 'pg_extension'::regclass
      AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = d.classoid AND x.objid = d.objoid AND x.deptype = 'e')`,
  defaultGrant: `SELECT pg_get_userbyid(d.defaclrole) AS role, n.nspname AS schema, d.defaclobjtype AS objects,
      ${grants("d.defaclacl")} AS grants
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace`,
};

/** Returns the schema as one sorted line for each object. Throws if a query fails. */
export async function readSchema(client: pg.Client): Promise<string[]> {
  const lines: string[] = [];
  for (const [kind, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql);
    lines.push(...rows.map((row) => `${kind} ${JSON.stringify(row)}`));
  }
  return lines.sort();
}

/**
 * Return the schema of a database and the rows of each of its tables. Two calls
 * give equal lines when nothing changed between them.
 */
export async function snapshot(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { rows: tables } = await client.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT LIKE 'pg\\_%' AND schemaname <> 'information_schema' ORDER BY 1`,
    );
    const lines = await readSchema(client);
    for (const { name } of tables) {
      const { rows } = await client.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`);
      lines.push(...rows.map((r) => `${name} ${r.row}`));
    }
    return lines;
  } finally {
    await client.end();
  }
}
