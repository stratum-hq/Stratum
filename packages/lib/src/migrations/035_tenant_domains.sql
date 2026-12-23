-- Migration 035: The table tenant_domains, the custom domains of a tenant.
--
-- A tenant adds a domain unverified. Many tenants can hold the same unverified
-- domain, and only one can hold it verified (the partial unique index).
--
-- The security of the table is that of api_keys: forced row-level security,
-- the tenant policy without a subtree read, the control role policy, and no
-- privilege for the application login. stratum_apply_control_role() gets the
-- new table, so this migration creates the function again and applies it with
-- the same rules as the end of migration 032.
--
-- Safe to re-run, and safe in every tenant schema of migrateAllSchemas: no name
-- carries a schema.

CREATE TABLE IF NOT EXISTS tenant_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (domain = lower(domain)),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, domain)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenant_domains_verified
  ON tenant_domains (domain) WHERE verified_at IS NOT NULL;

ALTER TABLE tenant_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_domains FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_domains;
CREATE POLICY tenant_isolation ON tenant_domains FOR ALL
  USING ((SELECT stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ((SELECT stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE ALL ON tenant_domains FROM PUBLIC;

-- Default privileges can give a new table to the application login, also after
-- `stratum db roles` removed its privileges on api_keys. Each role keeps on
-- tenant_domains only what it holds on api_keys. This block grants nothing.
DO $revoke$
DECLARE
  v_schema text := pg_catalog.current_schema();
  v_path text := pg_catalog.current_setting('search_path');
  r record;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  FOR r IN
    SELECT a.grantee, a.privilege_type
      FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
     WHERE c.oid = pg_catalog.format('%I.tenant_domains', v_schema)::pg_catalog.regclass AND a.grantee <> c.relowner
    EXCEPT
    SELECT a.grantee, a.privilege_type
      FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
     WHERE c.oid = pg_catalog.format('%I.api_keys', v_schema)::pg_catalog.regclass
  LOOP
    EXECUTE pg_catalog.format('REVOKE %s ON %I.tenant_domains FROM %s', r.privilege_type, v_schema,
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(r.grantee)) END);
  END LOOP;
  PERFORM pg_catalog.set_config('search_path', v_path, true);
END $revoke$;

-- ---------------------------------------------------------------------------
-- stratum_apply_control_role() as migration 032 defines it, with tenant_domains.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION stratum_apply_control_role(role_name text, target_schema text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $apply$
DECLARE
  v_role text := role_name;
  v_schema text := target_schema;
  v_context text;
  v_existing text[];
  v_pg16 boolean := pg_catalog.current_setting('server_version_num')::int >= 160000;
  v_bootstrap text;
  v_table text;
  v_policy name;
  v_function regprocedure;
  v_tables text[] := ARRAY[
    'tenants', 'config_entries', 'permission_policies', 'audit_logs', 'webhook_events',
    'webhook_deliveries', 'webhooks', 'consent_records', 'abac_policies', 'api_keys',
    'tenant_domains',
    'roles', 'principal_roles', 'usage_events', 'regions', 'stratum_security'
  ];
BEGIN
  IF v_role IS NULL OR v_role !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'the control role must be a plain lowercase identifier, got "%"', v_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF pg_catalog.to_regnamespace(pg_catalog.quote_ident(v_schema)) IS NULL THEN
    RAISE EXCEPTION 'schema "%" does not exist', v_schema USING ERRCODE = 'invalid_schema_name';
  END IF;
  -- The first context line names this function. Its schema is not on the
  -- search path, so PostgreSQL prints the name qualified with it.
  GET DIAGNOSTICS v_context = PG_CONTEXT;
  IF pg_catalog.strpos(pg_catalog.split_part(v_context, E'\n', 1),
       'function ' || pg_catalog.quote_ident(v_schema) || '.stratum_apply_control_role(text,text) ') = 0 THEN
    RAISE EXCEPTION 'stratum_apply_control_role applies the control role only to the schema it is in, not to "%"', v_schema
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT r::text) INTO v_existing
    FROM pg_catalog.pg_policies p, pg_catalog.unnest(p.roles) r
   WHERE p.policyname = 'stratum_control_plane';
  IF pg_catalog.cardinality(v_existing) > 0 AND v_existing OPERATOR(pg_catalog.<>) ARRAY[v_role] THEN
    RAISE EXCEPTION 'this database already uses the control role %, not "%"', v_existing, v_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_bootstrap := pg_catalog.format('CREATE ROLE %I NOLOGIN;', v_role) || E'\n' ||
    CASE WHEN v_pg16
      THEN pg_catalog.format('GRANT %I TO %I WITH INHERIT TRUE, SET TRUE;', v_role, current_user)
      ELSE pg_catalog.format('GRANT %I TO %I;', v_role, current_user)
    END || E'\n' ||
    pg_catalog.format('SELECT %I.stratum_apply_control_role(%L, %L);', v_schema, v_role, v_schema);

  -- Roles are cluster-wide; serialize their creation within this database.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('stratum.control_role'));

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
    BEGIN
      EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN', v_role);
    EXCEPTION
      WHEN duplicate_object OR unique_violation THEN
        NULL; -- created concurrently, by another database's migration
      WHEN insufficient_privilege THEN
        RAISE EXCEPTION E'role "%" cannot create the Stratum control role "%". Run this once as a superuser:\n%',
          current_user, v_role, v_bootstrap
          USING ERRCODE = 'insufficient_privilege';
    END;
  END IF;

  -- The control role passes every Stratum policy, so it must not be usable
  -- as a login, and must not carry attributes that bypass the policies.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role AND (rolcanlogin OR rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'the control role "%" must be NOLOGIN NOSUPERUSER NOBYPASSRLS; run ALTER ROLE % NOLOGIN NOSUPERUSER NOBYPASSRLS and apply it again',
      v_role, pg_catalog.quote_ident(v_role)
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF NOT pg_catalog.pg_has_role(current_user, v_role, 'USAGE') OR (v_pg16 AND NOT pg_catalog.pg_has_role(current_user, v_role, 'SET')) THEN
    BEGIN
      IF v_pg16 THEN
        EXECUTE pg_catalog.format('GRANT %I TO %I WITH INHERIT TRUE, SET TRUE', v_role, current_user);
      ELSE
        EXECUTE pg_catalog.format('GRANT %I TO %I', v_role, current_user);
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION E'role "%" is not a member of the Stratum control role "%" and cannot grant that itself. Run this once as a superuser:\n%',
        current_user, v_role, v_bootstrap
        USING ERRCODE = 'insufficient_privilege';
    END;
    IF NOT pg_catalog.pg_has_role(current_user, v_role, 'USAGE') THEN
      RAISE EXCEPTION 'role "%" is a member of the control role "%" but does not inherit its privileges (NOINHERIT)',
        current_user, v_role
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- The control role owns the helpers below, so it needs the schema and the
  -- tables they read. It gets the same rights on every Stratum table, so that
  -- membership in it is all the library's admin login needs.
  BEGIN
    EXECUTE pg_catalog.format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', v_schema, v_role);
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION E'role "%" cannot grant the control role "%" USAGE and CREATE on schema "%". Run this once as a superuser:\n%',
      current_user, v_role, v_schema, v_bootstrap
      USING ERRCODE = 'insufficient_privilege';
  END;
  -- Only roles granted CREATE by name may create objects in the schema.
  EXECUTE pg_catalog.format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', v_schema);

  FOREACH v_table IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO %I', v_schema, v_table, v_role);
  END LOOP;

  -- Row-level security of the Stratum tables, reset to the canonical set:
  -- every policy on them is dropped, RLS is enabled and forced, and the
  -- policies of 019, 020, 031, 032 (in its legacy form) and 035 are created again,
  -- with stratum_control_plane for the control role. Whatever a former owner
  -- of the tables changed or added is gone afterwards. The statements below
  -- are rendered by policiesPlpgsql() in @stratum-hq/lib (stratum-policies.ts);
  -- a unit test keeps the two identical.
  FOREACH v_table IN ARRAY v_tables LOOP
    FOR v_policy IN
      SELECT p.polname FROM pg_policy p WHERE p.polrelid = format('%I.%I', v_schema, v_table)::regclass
    LOOP
      EXECUTE format('DROP POLICY %I ON %I.%I', v_policy, v_schema, v_table);
    END LOOP;
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, v_table);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_schema, v_table);
  END LOOP;
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.config_entries FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.permission_policies FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.audit_logs FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.webhook_events FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.webhooks FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.consent_records FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.abac_policies FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.api_keys FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.tenant_domains FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.roles FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.usage_events FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.tenants FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.webhook_deliveries FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR EXISTS (SELECT 1 FROM %1$I.webhook_events we WHERE we.id = webhook_deliveries.event_id AND we.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR EXISTS (SELECT 1 FROM %1$I.webhook_events we WHERE we.id = webhook_deliveries.event_id AND we.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_isolation ON %1$I.principal_roles FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass()) OR EXISTS (SELECT 1 FROM %1$I.roles r WHERE r.id = principal_roles.role_id AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()) OR EXISTS (SELECT 1 FROM %1$I.roles r WHERE r.id = principal_roles.role_id AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.config_entries FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]) AND NOT sensitive)$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.permission_policies FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.audit_logs FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.webhook_events FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.consent_records FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.abac_policies FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.roles FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.usage_events FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.tenants FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[]))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.webhook_deliveries FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND EXISTS (SELECT 1 FROM %1$I.webhook_events we WHERE we.id = webhook_deliveries.event_id AND we.tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[])))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY tenant_subtree_read ON %1$I.principal_roles FOR SELECT USING (current_setting('app.tenant_scope', true) = 'subtree' AND EXISTS (SELECT 1 FROM %1$I.roles r WHERE r.id = principal_roles.role_id AND r.tenant_id = ANY ((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[])))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY stratum_legacy_bypass ON %1$I.regions FOR ALL USING ((SELECT %1$I.stratum_legacy_bypass())) WITH CHECK ((SELECT %1$I.stratum_legacy_bypass()))$pol$, v_schema);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.tenants AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.config_entries AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.permission_policies AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.audit_logs AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.webhook_events AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.webhook_deliveries AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.webhooks AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.consent_records AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.abac_policies AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.api_keys AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.tenant_domains AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.roles AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.principal_roles AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.usage_events AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.regions AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);
  EXECUTE format($pol$CREATE POLICY stratum_control_plane ON %1$I.stratum_security AS PERMISSIVE FOR ALL TO %2$I USING (true) WITH CHECK (true)$pol$, v_schema, v_role);

  -- stratum_legacy_bypass(): as part 1 of migration 032 creates it. Created
  -- again here so that its body and settings are the migration's, whoever
  -- owned it before.
  EXECUTE pg_catalog.format($fn$
CREATE OR REPLACE FUNCTION %1$I.stratum_legacy_bypass()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
BEGIN
  IF pg_catalog.current_setting('app.bypass_rls', true) IS DISTINCT FROM 'on' THEN
    RETURN false;
  END IF;
  RETURN coalesce((SELECT s.legacy_guc_bypass FROM %1$I.stratum_security s WHERE s.id), false);
END;
$body$
$fn$, v_schema);

  -- stratum_subtree_tenant_ids(): the body of 031, SECURITY DEFINER, without
  -- the SET app.* clauses. It no longer clears app.tenant_scope, so its query
  -- on tenants is evaluated with the caller's scope. That cannot recurse: the
  -- control role's policy is USING (true), and PostgreSQL folds
  -- `true OR <tenant_subtree_read>` to true before it plans the subquery that
  -- would call this function again. An integration test pins this.
  EXECUTE pg_catalog.format($fn$
    CREATE OR REPLACE FUNCTION %1$I.stratum_subtree_tenant_ids()
    RETURNS uuid[]
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $body$
  WITH cur AS (
    SELECT t.id, pg_catalog.rtrim(t.ancestry_path, '/') || '/' || t.id::text AS sub
    FROM %1$I.tenants t
    WHERE t.id = NULLIF(pg_catalog.current_setting('app.current_tenant_id', true), '')::uuid
  )
  SELECT coalesce(pg_catalog.array_agg(s.id), '{}'::uuid[])
  FROM (
    SELECT cur.id FROM cur
    UNION ALL
    SELECT d.id
    FROM cur
    JOIN %1$I.tenants d
      ON d.ancestry_path OPERATOR(pg_catalog.~>=~) cur.sub
     AND d.ancestry_path OPERATOR(pg_catalog.~<~) (cur.sub || '0')
     AND (d.ancestry_path = cur.sub OR d.ancestry_path LIKE cur.sub || '/%%')
  ) s
    $body$
  $fn$, v_schema);

  -- refuse_tenant_parent_cycle(): the body of 029, SECURITY DEFINER, without
  -- the SET clause.
  EXECUTE pg_catalog.format($fn$
    CREATE OR REPLACE FUNCTION %1$I.refuse_tenant_parent_cycle()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $body$
BEGIN
  IF NEW.parent_id = NEW.id OR EXISTS (
    WITH RECURSIVE up(id, parent_id, seen) AS (
      SELECT t.id, t.parent_id, ARRAY[t.id]
      FROM %1$I.tenants t
      WHERE t.id = NEW.parent_id
      UNION ALL
      SELECT t.id, t.parent_id, up.seen OPERATOR(pg_catalog.||) t.id
      FROM %1$I.tenants t
      JOIN up ON t.id = up.parent_id
      WHERE t.id OPERATOR(pg_catalog.<>) ALL (up.seen)
    )
    SELECT 1 FROM up WHERE up.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'tenant %% cannot be its own ancestor (parent_id cycle)', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
    $body$
  $fn$, v_schema);

  -- The tree-column guard of 031, which now accepts a member of the control
  -- role. It is not SECURITY DEFINER: it checks the role that runs the
  -- statement. pg_has_role(..., 'USAGE') is true for a member that inherits
  -- the role's privileges and for a superuser. ancestry_ltree is compared as
  -- text, because the ltree operators are not on its search path.
  EXECUTE pg_catalog.format($fn$
    CREATE OR REPLACE FUNCTION %1$I.refuse_tenant_tree_column_change()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
    AS $body$
    BEGIN
      IF (
           NEW.parent_id IS DISTINCT FROM OLD.parent_id
        OR NEW.ancestry_path IS DISTINCT FROM OLD.ancestry_path
        OR NEW.depth IS DISTINCT FROM OLD.depth
        OR NEW.ancestry_ltree::text IS DISTINCT FROM OLD.ancestry_ltree::text
      ) AND NOT pg_catalog.pg_has_role(current_user, %2$L, 'USAGE')
        AND NOT (SELECT %1$I.stratum_legacy_bypass()) THEN
        RAISE EXCEPTION 'tenant %% tree columns (parent_id, ancestry_path, depth, ancestry_ltree) change only through the Stratum control role', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END;
    $body$
  $fn$, v_schema, v_role);

  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.refuse_tenant_parent_cycle() FROM PUBLIC', v_schema);
  EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %I.refuse_tenant_tree_column_change() FROM PUBLIC', v_schema);

  EXECUTE pg_catalog.format('ALTER FUNCTION %I.stratum_legacy_bypass() OWNER TO %I', v_schema, v_role);
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.stratum_subtree_tenant_ids() OWNER TO %I', v_schema, v_role);
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.refuse_tenant_parent_cycle() OWNER TO %I', v_schema, v_role);
  EXECUTE pg_catalog.format('ALTER FUNCTION %I.refuse_tenant_tree_column_change() OWNER TO %I', v_schema, v_role);

  -- The other Stratum functions, this one included, are taken from an owner
  -- that is not a member of the control role (such as a former owner of the
  -- tables) by the role that applies it, so that no such owner can change
  -- them. An owner that is a member, such as the admin login, keeps them.
  FOR v_function IN
    SELECT p.oid::regprocedure FROM pg_proc p
     WHERE p.pronamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(v_schema))
       AND p.proname = ANY (ARRAY['update_updated_at_column', 'maintain_ancestry_ltree',
                                  'propagate_ancestry_ltree', 'stratum_apply_control_role'])
       AND NOT pg_catalog.pg_has_role(p.proowner, v_role, 'USAGE')
  LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO %I', v_function, current_user);
  END LOOP;
END;
$apply$;

REVOKE ALL ON FUNCTION stratum_apply_control_role(text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Apply the control role now, when the migration may; otherwise warn. The
-- rules are those of the end of migration 032.
-- ---------------------------------------------------------------------------
DO $control$
DECLARE
  v_schema text := pg_catalog.current_schema();
  v_path text := pg_catalog.current_setting('search_path');
  v_role text;
  v_set text;
  v_default text;
  v_opt_in boolean;
  v_existing text[];
  v_message text;
  v_ns oid;
  v_tables text[];
  v_functions text[];
  v_problems text[];
  r record;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  v_role := NULLIF(pg_catalog.current_setting('stratum.control_role', true), '');
  -- The opt-in counts only when this session set it: RESET shows the value
  -- the session would have without it.
  v_set := pg_catalog.current_setting('stratum.apply_control_role', true);
  -- RESET has no LOCAL form, so it clears the session's value too. The
  -- set_config() below restores it for this transaction only: once the
  -- migration commits, a session-level opt-in is gone, which is intended
  -- (migrate() sets it per transaction).
  RESET stratum.apply_control_role;
  v_default := pg_catalog.current_setting('stratum.apply_control_role', true);
  PERFORM pg_catalog.set_config('stratum.apply_control_role', coalesce(v_set, ''), true);
  v_opt_in := coalesce(v_set = 'on' AND v_default IS DISTINCT FROM 'on', false);
  SELECT pg_catalog.array_agg(DISTINCT pr::text) INTO v_existing
    FROM pg_catalog.pg_policies p, pg_catalog.unnest(p.roles) pr
   WHERE p.policyname = 'stratum_control_plane';
  IF v_role IS NULL THEN
    v_role := CASE WHEN pg_catalog.cardinality(v_existing) = 1 THEN v_existing[1] ELSE 'stratum_control' END;
  END IF;

  IF NOT v_opt_in
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper)
     AND NOT (EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role)
              AND pg_catalog.pg_has_role(current_user, v_role, 'USAGE')) THEN
    RAISE WARNING E'Stratum control-role hardening is NOT active in schema "%": the migration did not run with the control-role opt-in (migrate({ applyControlRole: true }), or Stratum autoMigrate with adminPool), so it does not grant the control role to "%". Run this once as a superuser, naming the admin login of the library:\n%\nor run `stratum db roles --apply`. Until then, this database keeps the pre-1.8 behavior.',
      v_schema, current_user,
      pg_catalog.format('CREATE ROLE %I NOLOGIN;', v_role) || E'\n' ||
      pg_catalog.format('GRANT %I TO <admin login> WITH INHERIT TRUE, SET TRUE;', v_role) || E'\n' ||
      pg_catalog.format('SELECT %I.stratum_apply_control_role(%L, %L);', v_schema, v_role, v_schema);
    PERFORM pg_catalog.set_config('search_path', v_path, true);
    RETURN;
  END IF;

  -- The integrity check of bootstrapRolesSql(), rendered by
  -- integrityChecksPlpgsql() in @stratum-hq/lib (role-model.ts); a unit test
  -- keeps the two identical.
  v_ns := pg_catalog.to_regnamespace(pg_catalog.quote_ident(v_schema));
  v_tables := ARRAY['_migrations', 'abac_policies', 'api_keys', 'audit_logs', 'config_entries', 'consent_records', 'permission_policies', 'principal_roles', 'regions', 'roles', 'stratum_security', 'tenant_domains', 'tenants', 'usage_events', 'webhook_deliveries', 'webhook_events', 'webhooks'];
  v_functions := ARRAY['update_updated_at_column', 'maintain_ancestry_ltree', 'propagate_ancestry_ltree', 'refuse_tenant_parent_cycle', 'refuse_tenant_tree_column_change', 'stratum_subtree_tenant_ids', 'stratum_legacy_bypass', 'stratum_apply_control_role'];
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
      FROM (VALUES ('update_updated_at_column', ARRAY['301a884953d37769916294bb60562e05']), ('maintain_ancestry_ltree', ARRAY['ddce857b77ffe5dad27239825949c886']), ('propagate_ancestry_ltree', ARRAY['a79bc2cb286893cb622c336876491759']), ('stratum_apply_control_role', ARRAY['c5b73cf28506850bd4fce4b02a7442e2', '78e5309852d1a441403e8d7f743b9446'])) AS f(name, md5)
      LEFT JOIN pg_proc p ON p.pronamespace = v_ns AND p.proname = f.name
  LOOP
    IF r.present AND NOT r.same_body THEN
      v_problems := v_problems || format('function %I has a body the migrations did not give it', r.name);
    ELSIF r.present AND r.proconfig IS NOT NULL AND r.proconfig <> ARRAY['search_path=pg_catalog, pg_temp'] THEN
      v_problems := v_problems || format('function %I has settings %s', r.name, r.proconfig::text);
    ELSIF r.present AND r.name = 'stratum_apply_control_role' AND (r.prosecdef OR r.proconfig IS NULL) THEN
      v_problems := v_problems || 'function stratum_apply_control_role is not SECURITY INVOKER with its pinned search_path';
    END IF;
  END LOOP;
  IF pg_catalog.cardinality(v_problems) > 0 THEN
    RAISE WARNING E'Stratum control-role hardening is NOT active in schema "%": the Stratum tables carry objects the Stratum migrations did not create:\n  %\nSuch objects run with the rights of whoever writes to the tables. Remove them (or restore the Stratum functions from the migrations), then run `stratum db roles --apply`. Until then, this database keeps the pre-1.8 behavior.',
      v_schema, pg_catalog.array_to_string(v_problems, E'\n  ');
    PERFORM pg_catalog.set_config('search_path', v_path, true);
    RETURN;
  END IF;

  BEGIN
    EXECUTE pg_catalog.format('SELECT %I.stratum_apply_control_role(%L, %L)', v_schema, v_role, v_schema);
  EXCEPTION WHEN insufficient_privilege THEN
    -- Everything the call did is rolled back to here; part 1 stays.
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    RAISE WARNING E'Stratum control-role hardening is NOT active in schema "%": %\nUntil that SQL runs, this database keeps the pre-1.8 behavior.',
      v_schema, v_message;
  END;
  PERFORM pg_catalog.set_config('search_path', v_path, true);
END
$control$;
