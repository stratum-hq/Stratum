-- Stored database: @stratum-hq/lib 1.7.0, last migration 031_subtree_read_scope.sql.
-- All data is invented. Do not edit: scripts/create-upgrade-fixtures.mjs writes this file.
-- Restore into an empty database, with restoreStoredDatabase() or psql.

--
-- PostgreSQL database dump
--


-- Dumped from database version 16.15 (Debian 16.15-1.pgdg13+2)
-- Dumped by pg_dump version 16.15 (Debian 16.15-1.pgdg13+2)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET search_path = public;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: ltree; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS ltree WITH SCHEMA public;


--
-- Name: EXTENSION ltree; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION ltree IS 'data type for hierarchical tree-like structures';


--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;


--
-- Name: EXTENSION "uuid-ossp"; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)';


--
-- Name: maintain_ancestry_ltree(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.maintain_ancestry_ltree() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.parent_id IS NULL THEN
    NEW.ancestry_ltree = NEW.slug::ltree;
  ELSE
    SELECT ancestry_ltree || NEW.slug::ltree INTO NEW.ancestry_ltree
    FROM tenants WHERE id = NEW.parent_id;
  END IF;
  RETURN NEW;
END;
$$;



--
-- Name: propagate_ancestry_ltree(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.propagate_ancestry_ltree() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE tenants SET slug = slug WHERE parent_id = NEW.id;
  RETURN NULL;
END;
$$;



--
-- Name: refuse_tenant_parent_cycle(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.refuse_tenant_parent_cycle() RETURNS trigger
    LANGUAGE plpgsql
    SET "app.bypass_rls" TO 'on'
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.parent_id = NEW.id OR EXISTS (
    WITH RECURSIVE up(id, parent_id, seen) AS (
      SELECT t.id, t.parent_id, ARRAY[t.id]
      FROM tenants t
      WHERE t.id = NEW.parent_id
      UNION ALL
      SELECT t.id, t.parent_id, up.seen || t.id
      FROM tenants t
      JOIN up ON t.id = up.parent_id
      WHERE t.id <> ALL (up.seen)
    )
    SELECT 1 FROM up WHERE up.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'tenant % cannot be its own ancestor (parent_id cycle)', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;



--
-- Name: refuse_tenant_tree_column_change(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.refuse_tenant_tree_column_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF current_setting('app.bypass_rls', true) IS DISTINCT FROM 'on' AND (
       NEW.parent_id IS DISTINCT FROM OLD.parent_id
    OR NEW.ancestry_path IS DISTINCT FROM OLD.ancestry_path
    OR NEW.depth IS DISTINCT FROM OLD.depth
    OR NEW.ancestry_ltree IS DISTINCT FROM OLD.ancestry_ltree
  ) THEN
    RAISE EXCEPTION 'tenant % tree columns (parent_id, ancestry_path, depth, ancestry_ltree) change only under app.bypass_rls', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;



--
-- Name: stratum_subtree_tenant_ids(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.stratum_subtree_tenant_ids() RETURNS uuid[]
    LANGUAGE sql STABLE
    SET "app.bypass_rls" TO 'on'
    SET "app.tenant_scope" TO ''
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
  WITH cur AS (
    SELECT t.id, rtrim(t.ancestry_path, '/') || '/' || t.id::text AS sub
    FROM tenants t
    WHERE t.id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  )
  SELECT coalesce(array_agg(s.id), '{}'::uuid[])
  FROM (
    SELECT cur.id FROM cur
    UNION ALL
    SELECT d.id
    FROM cur
    JOIN tenants d
      ON d.ancestry_path ~>=~ cur.sub
     AND d.ancestry_path ~<~ (cur.sub || '0')
     AND (d.ancestry_path = cur.sub OR d.ancestry_path LIKE cur.sub || '/%')
  ) s
$$;



--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: postgres
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;



SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: _migrations; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public._migrations (
    id integer NOT NULL,
    name text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);



--
-- Name: _migrations_id_seq; Type: SEQUENCE; Schema: public; Owner: postgres
--

CREATE SEQUENCE public._migrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;



--
-- Name: _migrations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: postgres
--

ALTER SEQUENCE public._migrations_id_seq OWNED BY public._migrations.id;


--
-- Name: abac_policies; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.abac_policies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    resource_type text NOT NULL,
    action text NOT NULL,
    effect text NOT NULL,
    conditions jsonb DEFAULT '[]'::jsonb NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    mode text DEFAULT 'INHERITED'::text NOT NULL,
    source_tenant_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT abac_policies_effect_check CHECK ((effect = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT abac_policies_mode_check CHECK ((mode = ANY (ARRAY['LOCKED'::text, 'INHERITED'::text, 'DELEGATED'::text])))
);

ALTER TABLE ONLY public.abac_policies FORCE ROW LEVEL SECURITY;



--
-- Name: api_keys; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.api_keys (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    tenant_id uuid,
    key_hash text NOT NULL,
    key_prefix character varying(16),
    name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    scopes text[] DEFAULT '{read,write}'::text[] NOT NULL,
    expires_at timestamp with time zone,
    rate_limit_max integer,
    rate_limit_window text,
    role_id uuid,
    hash_version smallint DEFAULT 1 NOT NULL
);

ALTER TABLE ONLY public.api_keys FORCE ROW LEVEL SECURITY;



--
-- Name: audit_logs; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.audit_logs (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    actor_id text NOT NULL,
    actor_type text NOT NULL,
    action text NOT NULL,
    resource_type text NOT NULL,
    resource_id text,
    tenant_id uuid,
    source_ip inet,
    request_id text,
    before_state jsonb,
    after_state jsonb,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_logs_actor_type_check CHECK ((actor_type = ANY (ARRAY['api_key'::text, 'jwt'::text, 'system'::text])))
);

ALTER TABLE ONLY public.audit_logs FORCE ROW LEVEL SECURITY;



--
-- Name: config_entries; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.config_entries (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    inherited boolean DEFAULT false NOT NULL,
    source_tenant_id uuid NOT NULL,
    locked boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    sensitive boolean DEFAULT false NOT NULL
);

ALTER TABLE ONLY public.config_entries FORCE ROW LEVEL SECURITY;



--
-- Name: consent_records; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.consent_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    subject_id text NOT NULL,
    purpose text NOT NULL,
    granted boolean DEFAULT true NOT NULL,
    granted_at timestamp with time zone DEFAULT now(),
    revoked_at timestamp with time zone,
    expires_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.consent_records FORCE ROW LEVEL SECURITY;



--
-- Name: permission_policies; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.permission_policies (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb DEFAULT 'true'::jsonb NOT NULL,
    mode text DEFAULT 'INHERITED'::text NOT NULL,
    revocation_mode text DEFAULT 'CASCADE'::text NOT NULL,
    source_tenant_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT permission_policies_mode_check CHECK ((mode = ANY (ARRAY['LOCKED'::text, 'INHERITED'::text, 'DELEGATED'::text]))),
    CONSTRAINT permission_policies_revocation_mode_check CHECK ((revocation_mode = ANY (ARRAY['CASCADE'::text, 'SOFT'::text, 'PERMANENT'::text])))
);

ALTER TABLE ONLY public.permission_policies FORCE ROW LEVEL SECURITY;



--
-- Name: principal_roles; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.principal_roles (
    principal_type text NOT NULL,
    principal_id text NOT NULL,
    role_id uuid NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.principal_roles FORCE ROW LEVEL SECURITY;



--
-- Name: regions; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.regions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    display_name text NOT NULL,
    slug text NOT NULL,
    control_plane_url text,
    database_url_encrypted text,
    is_primary boolean DEFAULT false NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT regions_status_check CHECK ((status = ANY (ARRAY['active'::text, 'draining'::text, 'inactive'::text])))
);



--
-- Name: COLUMN regions.database_url_encrypted; Type: COMMENT; Schema: public; Owner: postgres
--

COMMENT ON COLUMN public.regions.database_url_encrypted IS 'AES-256-GCM encrypted PostgreSQL connection string. Use encrypt()/decrypt() from @stratum-hq/lib.';


--
-- Name: roles; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.roles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    scopes text[] DEFAULT ARRAY['read'::text] NOT NULL,
    tenant_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.roles FORCE ROW LEVEL SECURITY;



--
-- Name: tenants; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.tenants (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    parent_id uuid,
    ancestry_path text NOT NULL,
    ancestry_ltree public.ltree,
    depth integer DEFAULT 0 NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    isolation_strategy text DEFAULT 'SHARED_RLS'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    connection_config jsonb,
    region_id uuid,
    sort_order integer DEFAULT 0 NOT NULL,
    CONSTRAINT tenants_isolation_strategy_check CHECK ((isolation_strategy = ANY (ARRAY['SHARED_RLS'::text, 'SCHEMA_PER_TENANT'::text, 'DB_PER_TENANT'::text]))),
    CONSTRAINT tenants_slug_check CHECK ((slug ~ '^[a-z][a-z0-9_]{0,62}$'::text)),
    CONSTRAINT tenants_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'suspended'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.tenants FORCE ROW LEVEL SECURITY;



--
-- Name: usage_events; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.usage_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    tenant_id uuid NOT NULL,
    metric text NOT NULL,
    quantity bigint DEFAULT 1 NOT NULL,
    idempotency_key text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT usage_events_quantity_check CHECK ((quantity >= 0))
);

ALTER TABLE ONLY public.usage_events FORCE ROW LEVEL SECURITY;



--
-- Name: webhook_deliveries; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.webhook_deliveries (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    webhook_id uuid NOT NULL,
    event_id uuid NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_retry_at timestamp with time zone,
    last_error text,
    response_code integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT webhook_deliveries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.webhook_deliveries FORCE ROW LEVEL SECURITY;



--
-- Name: webhook_events; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.webhook_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    type text NOT NULL,
    tenant_id uuid NOT NULL,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.webhook_events FORCE ROW LEVEL SECURITY;



--
-- Name: webhooks; Type: TABLE; Schema: public; Owner: postgres
--

CREATE TABLE public.webhooks (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    tenant_id uuid,
    url text NOT NULL,
    secret_hash text NOT NULL,
    events text[] DEFAULT '{}'::text[] NOT NULL,
    active boolean DEFAULT true NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.webhooks FORCE ROW LEVEL SECURITY;



--
-- Name: _migrations id; Type: DEFAULT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public._migrations ALTER COLUMN id SET DEFAULT nextval('public._migrations_id_seq'::regclass);


--
-- Data for Name: _migrations; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public._migrations VALUES (1, '001_init.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (2, '002_schema_isolation.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (3, '003_db_isolation.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (4, '004_webhooks.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (5, '005_audit_logs.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (6, '006_api_key_scopes.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (7, '007_sensitive_config.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (8, '008_api_key_management.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (9, '009_consent.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (10, '010_multi_region.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (11, '011_demo_bootstrap.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (12, '012_roles.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (13, '013_api_key_hmac.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (14, '014_sort_order.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (15, '015_region_url_encryption.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (16, '016_migration_alias.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (17, '017_abac_policies.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (18, '018_principal_roles.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (19, '019_rls_policies.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (20, '020_usage_events.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (21, '021_tenant_status_suspended.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (22, '022_roles_name_per_tenant.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (23, '024_propagate_ancestry_ltree.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (24, '025_redact_sensitive_config_audit.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (25, '026_redact_webhook_secret_audit.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (26, '027_tenant_status_pending.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (27, '028_ancestry_path_prefix_index.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (28, '029_tenant_parent_cycle_guard.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (29, '030_redact_url_credentials_audit.sql', '2026-01-01 00:00:00+00');
INSERT INTO public._migrations VALUES (30, '031_subtree_read_scope.sql', '2026-01-01 00:00:00+00');


--
-- Data for Name: abac_policies; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.abac_policies VALUES ('50000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'Example policy', 'document', 'read', 'allow', '[]', 0, 'INHERITED', '10000000-0000-4000-8000-000000000001', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: api_keys; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.api_keys VALUES ('50000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000002', 'invented-key-hash', 'invented', 'Example key', '2026-01-01 00:00:00+00', NULL, NULL, '{read}', NULL, NULL, NULL, '30000000-0000-4000-8000-000000000001', 1);


--
-- Data for Name: audit_logs; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.audit_logs VALUES ('50000000-0000-4000-8000-000000000006', 'example-actor', 'system', 'tenant.created', 'tenant', '10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', NULL, NULL, NULL, NULL, '{}', '2026-01-01 00:00:00+00');


--
-- Data for Name: config_entries; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.config_entries VALUES ('50000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'example.limit', '10', false, '10000000-0000-4000-8000-000000000001', true, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00', false);


--
-- Data for Name: consent_records; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.consent_records VALUES ('50000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000003', 'example-subject', 'example-purpose', true, '2026-01-01 00:00:00+00', NULL, NULL, '{}', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: permission_policies; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.permission_policies VALUES ('50000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'example.read', 'true', 'INHERITED', 'CASCADE', '10000000-0000-4000-8000-000000000001', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: principal_roles; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.principal_roles VALUES ('user', 'example-user', '30000000-0000-4000-8000-000000000001', '2026-01-01 00:00:00+00');


--
-- Data for Name: regions; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.regions VALUES ('20000000-0000-4000-8000-000000000001', 'Example Region', 'example_region', NULL, NULL, true, 'active', '{}', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: roles; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.roles VALUES ('30000000-0000-4000-8000-000000000001', 'example_reader', 'Example role', '{read}', '10000000-0000-4000-8000-000000000002', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: tenants; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.tenants VALUES ('10000000-0000-4000-8000-000000000001', NULL, '/', 'example_root', 0, 'Example Root', 'example_root', '{}', '{}', 'SHARED_RLS', 'active', NULL, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00', NULL, '20000000-0000-4000-8000-000000000001', 0);
INSERT INTO public.tenants VALUES ('10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', '/10000000-0000-4000-8000-000000000001', 'example_root.example_middle', 1, 'Example Middle', 'example_middle', '{}', '{}', 'SHARED_RLS', 'active', NULL, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00', NULL, '20000000-0000-4000-8000-000000000001', 0);
INSERT INTO public.tenants VALUES ('10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002', '/10000000-0000-4000-8000-000000000001/10000000-0000-4000-8000-000000000002', 'example_root.example_middle.example_leaf', 2, 'Example Leaf', 'example_leaf', '{}', '{}', 'SHARED_RLS', 'active', NULL, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00', NULL, '20000000-0000-4000-8000-000000000001', 0);


--
-- Data for Name: usage_events; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.usage_events VALUES ('50000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000003', 'example.requests', 5, NULL, '{}', '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: webhook_deliveries; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.webhook_deliveries VALUES ('50000000-0000-4000-8000-000000000005', '40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002', 'success', 1, NULL, NULL, NULL, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Data for Name: webhook_events; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.webhook_events VALUES ('40000000-0000-4000-8000-000000000002', 'tenant.created', '10000000-0000-4000-8000-000000000001', '{"example": true}', '2026-01-01 00:00:00+00');


--
-- Data for Name: webhooks; Type: TABLE DATA; Schema: public; Owner: postgres
--

INSERT INTO public.webhooks VALUES ('40000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'https://example.com/hook', 'invented-webhook-value', '{tenant.created}', true, NULL, '2026-01-01 00:00:00+00', '2026-01-01 00:00:00+00');


--
-- Name: _migrations_id_seq; Type: SEQUENCE SET; Schema: public; Owner: postgres
--

SELECT pg_catalog.setval('public._migrations_id_seq', 30, true);


--
-- Name: _migrations _migrations_name_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public._migrations
    ADD CONSTRAINT _migrations_name_key UNIQUE (name);


--
-- Name: _migrations _migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public._migrations
    ADD CONSTRAINT _migrations_pkey PRIMARY KEY (id);


--
-- Name: abac_policies abac_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.abac_policies
    ADD CONSTRAINT abac_policies_pkey PRIMARY KEY (id);


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);


--
-- Name: audit_logs audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


--
-- Name: config_entries config_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.config_entries
    ADD CONSTRAINT config_entries_pkey PRIMARY KEY (id);


--
-- Name: config_entries config_entries_tenant_id_key_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.config_entries
    ADD CONSTRAINT config_entries_tenant_id_key_key UNIQUE (tenant_id, key);


--
-- Name: consent_records consent_records_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_pkey PRIMARY KEY (id);


--
-- Name: consent_records consent_records_tenant_id_subject_id_purpose_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_tenant_id_subject_id_purpose_key UNIQUE (tenant_id, subject_id, purpose);


--
-- Name: permission_policies permission_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.permission_policies
    ADD CONSTRAINT permission_policies_pkey PRIMARY KEY (id);


--
-- Name: permission_policies permission_policies_tenant_id_key_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.permission_policies
    ADD CONSTRAINT permission_policies_tenant_id_key_key UNIQUE (tenant_id, key);


--
-- Name: principal_roles principal_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.principal_roles
    ADD CONSTRAINT principal_roles_pkey PRIMARY KEY (principal_type, principal_id);


--
-- Name: regions regions_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.regions
    ADD CONSTRAINT regions_pkey PRIMARY KEY (id);


--
-- Name: regions regions_slug_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.regions
    ADD CONSTRAINT regions_slug_key UNIQUE (slug);


--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);


--
-- Name: tenants tenants_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);


--
-- Name: tenants tenants_slug_key; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_slug_key UNIQUE (slug);


--
-- Name: usage_events usage_events_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.usage_events
    ADD CONSTRAINT usage_events_pkey PRIMARY KEY (id);


--
-- Name: webhook_deliveries webhook_deliveries_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id);


--
-- Name: webhook_events webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_pkey PRIMARY KEY (id);


--
-- Name: webhooks webhooks_pkey; Type: CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_pkey PRIMARY KEY (id);


--
-- Name: idx_abac_policies_resource_action; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_abac_policies_resource_action ON public.abac_policies USING btree (resource_type, action);


--
-- Name: idx_abac_policies_tenant_id; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_abac_policies_tenant_id ON public.abac_policies USING btree (tenant_id);


--
-- Name: idx_api_keys_expires; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_api_keys_expires ON public.api_keys USING btree (expires_at) WHERE (expires_at IS NOT NULL);


--
-- Name: idx_api_keys_key_hash; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX idx_api_keys_key_hash ON public.api_keys USING btree (key_hash);


--
-- Name: idx_api_keys_last_used; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_api_keys_last_used ON public.api_keys USING btree (last_used_at);


--
-- Name: idx_audit_action; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_audit_action ON public.audit_logs USING btree (action);


--
-- Name: idx_audit_actor; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_audit_actor ON public.audit_logs USING btree (actor_id);


--
-- Name: idx_audit_created; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_audit_created ON public.audit_logs USING btree (created_at);


--
-- Name: idx_audit_resource; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_audit_resource ON public.audit_logs USING btree (resource_type, resource_id);


--
-- Name: idx_audit_tenant; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_audit_tenant ON public.audit_logs USING btree (tenant_id);


--
-- Name: idx_consent_purpose; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_consent_purpose ON public.consent_records USING btree (purpose);


--
-- Name: idx_consent_subject; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_consent_subject ON public.consent_records USING btree (subject_id);


--
-- Name: idx_consent_tenant; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_consent_tenant ON public.consent_records USING btree (tenant_id);


--
-- Name: idx_deliveries_event; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_deliveries_event ON public.webhook_deliveries USING btree (event_id);


--
-- Name: idx_deliveries_retry; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_deliveries_retry ON public.webhook_deliveries USING btree (next_retry_at) WHERE (status = 'pending'::text);


--
-- Name: idx_deliveries_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_deliveries_status ON public.webhook_deliveries USING btree (status) WHERE (status = 'pending'::text);


--
-- Name: idx_deliveries_webhook; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_deliveries_webhook ON public.webhook_deliveries USING btree (webhook_id);


--
-- Name: idx_permission_source; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_permission_source ON public.permission_policies USING btree (source_tenant_id);


--
-- Name: idx_principal_roles_role_id; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_principal_roles_role_id ON public.principal_roles USING btree (role_id);


--
-- Name: idx_regions_slug; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_regions_slug ON public.regions USING btree (slug);


--
-- Name: idx_regions_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_regions_status ON public.regions USING btree (status);


--
-- Name: idx_roles_tenant_id; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_roles_tenant_id ON public.roles USING btree (tenant_id);


--
-- Name: idx_tenant_ancestry; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_ancestry ON public.tenants USING gist (ancestry_ltree);


--
-- Name: idx_tenant_ancestry_path_prefix; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_ancestry_path_prefix ON public.tenants USING btree (ancestry_path text_pattern_ops);


--
-- Name: idx_tenant_depth; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_depth ON public.tenants USING btree (depth);


--
-- Name: idx_tenant_parent; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_parent ON public.tenants USING btree (parent_id);


--
-- Name: idx_tenant_slug; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_slug ON public.tenants USING btree (slug);


--
-- Name: idx_tenant_sort_order; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_sort_order ON public.tenants USING btree (parent_id, sort_order);


--
-- Name: idx_tenant_status; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenant_status ON public.tenants USING btree (status) WHERE (status = 'active'::text);


--
-- Name: idx_tenants_region; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_tenants_region ON public.tenants USING btree (region_id);


--
-- Name: idx_usage_tenant_metric_time; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_usage_tenant_metric_time ON public.usage_events USING btree (tenant_id, metric, occurred_at);


--
-- Name: idx_webhook_events_created; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_webhook_events_created ON public.webhook_events USING btree (created_at);


--
-- Name: idx_webhook_events_tenant; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_webhook_events_tenant ON public.webhook_events USING btree (tenant_id);


--
-- Name: idx_webhook_events_type; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_webhook_events_type ON public.webhook_events USING btree (type);


--
-- Name: idx_webhooks_active; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_webhooks_active ON public.webhooks USING btree (active) WHERE (active = true);


--
-- Name: idx_webhooks_tenant; Type: INDEX; Schema: public; Owner: postgres
--

CREATE INDEX idx_webhooks_tenant ON public.webhooks USING btree (tenant_id);


--
-- Name: roles_global_name_key; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX roles_global_name_key ON public.roles USING btree (name) WHERE (tenant_id IS NULL);


--
-- Name: roles_tenant_name_key; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX roles_tenant_name_key ON public.roles USING btree (tenant_id, name) WHERE (tenant_id IS NOT NULL);


--
-- Name: uq_usage_idempotency; Type: INDEX; Schema: public; Owner: postgres
--

CREATE UNIQUE INDEX uq_usage_idempotency ON public.usage_events USING btree (tenant_id, metric, idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: tenants guard_tenant_parent_cycle; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER guard_tenant_parent_cycle BEFORE INSERT OR UPDATE OF parent_id, slug ON public.tenants FOR EACH ROW WHEN ((new.parent_id IS NOT NULL)) EXECUTE FUNCTION public.refuse_tenant_parent_cycle();


--
-- Name: tenants guard_tenant_tree_columns; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER guard_tenant_tree_columns BEFORE UPDATE OF parent_id, ancestry_path, depth, ancestry_ltree ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.refuse_tenant_tree_column_change();


--
-- Name: tenants maintain_tenant_ancestry_ltree; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER maintain_tenant_ancestry_ltree BEFORE INSERT OR UPDATE OF parent_id, slug ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.maintain_ancestry_ltree();


--
-- Name: tenants propagate_tenant_ancestry_ltree; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER propagate_tenant_ancestry_ltree AFTER UPDATE OF parent_id, slug ON public.tenants FOR EACH ROW WHEN ((old.ancestry_ltree IS DISTINCT FROM new.ancestry_ltree)) EXECUTE FUNCTION public.propagate_ancestry_ltree();


--
-- Name: config_entries update_config_entries_updated_at; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER update_config_entries_updated_at BEFORE UPDATE ON public.config_entries FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: permission_policies update_permission_policies_updated_at; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER update_permission_policies_updated_at BEFORE UPDATE ON public.permission_policies FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: tenants update_tenants_updated_at; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER update_tenants_updated_at BEFORE UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: webhooks update_webhooks_updated_at; Type: TRIGGER; Schema: public; Owner: postgres
--

CREATE TRIGGER update_webhooks_updated_at BEFORE UPDATE ON public.webhooks FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: abac_policies abac_policies_source_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.abac_policies
    ADD CONSTRAINT abac_policies_source_tenant_id_fkey FOREIGN KEY (source_tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: abac_policies abac_policies_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.abac_policies
    ADD CONSTRAINT abac_policies_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: api_keys api_keys_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.roles(id) ON DELETE SET NULL;


--
-- Name: api_keys api_keys_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: audit_logs audit_logs_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE SET NULL;


--
-- Name: config_entries config_entries_source_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.config_entries
    ADD CONSTRAINT config_entries_source_tenant_id_fkey FOREIGN KEY (source_tenant_id) REFERENCES public.tenants(id);


--
-- Name: config_entries config_entries_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.config_entries
    ADD CONSTRAINT config_entries_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: consent_records consent_records_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.consent_records
    ADD CONSTRAINT consent_records_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: permission_policies permission_policies_source_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.permission_policies
    ADD CONSTRAINT permission_policies_source_tenant_id_fkey FOREIGN KEY (source_tenant_id) REFERENCES public.tenants(id);


--
-- Name: permission_policies permission_policies_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.permission_policies
    ADD CONSTRAINT permission_policies_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE RESTRICT;


--
-- Name: principal_roles principal_roles_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.principal_roles
    ADD CONSTRAINT principal_roles_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.roles(id) ON DELETE CASCADE;


--
-- Name: roles roles_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT roles_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenants tenants_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.tenants(id) ON DELETE RESTRICT;


--
-- Name: tenants tenants_region_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_region_id_fkey FOREIGN KEY (region_id) REFERENCES public.regions(id);


--
-- Name: usage_events usage_events_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.usage_events
    ADD CONSTRAINT usage_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: webhook_deliveries webhook_deliveries_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.webhook_events(id) ON DELETE CASCADE;


--
-- Name: webhook_deliveries webhook_deliveries_webhook_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_webhook_id_fkey FOREIGN KEY (webhook_id) REFERENCES public.webhooks(id) ON DELETE CASCADE;


--
-- Name: webhook_events webhook_events_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: webhooks webhooks_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: postgres
--

ALTER TABLE ONLY public.webhooks
    ADD CONSTRAINT webhooks_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: abac_policies; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.abac_policies ENABLE ROW LEVEL SECURITY;

--
-- Name: api_keys; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_logs; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: config_entries; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.config_entries ENABLE ROW LEVEL SECURITY;

--
-- Name: consent_records; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.consent_records ENABLE ROW LEVEL SECURITY;

--
-- Name: permission_policies; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.permission_policies ENABLE ROW LEVEL SECURITY;

--
-- Name: principal_roles; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.principal_roles ENABLE ROW LEVEL SECURITY;

--
-- Name: roles; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;

--
-- Name: abac_policies tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.abac_policies USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: api_keys tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.api_keys USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: audit_logs tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.audit_logs USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: config_entries tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.config_entries USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: consent_records tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.consent_records USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: permission_policies tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.permission_policies USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: principal_roles tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.principal_roles USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (EXISTS ( SELECT 1
   FROM public.roles r
  WHERE ((r.id = principal_roles.role_id) AND (r.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (EXISTS ( SELECT 1
   FROM public.roles r
  WHERE ((r.id = principal_roles.role_id) AND (r.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))))));


--
-- Name: roles tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.roles USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: tenants tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.tenants USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: usage_events tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.usage_events USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: webhook_deliveries tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.webhook_deliveries USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (EXISTS ( SELECT 1
   FROM public.webhook_events we
  WHERE ((we.id = webhook_deliveries.event_id) AND (we.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (EXISTS ( SELECT 1
   FROM public.webhook_events we
  WHERE ((we.id = webhook_deliveries.event_id) AND (we.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))))));


--
-- Name: webhook_events tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.webhook_events USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: webhooks tenant_isolation; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_isolation ON public.webhooks USING (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))) WITH CHECK (((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR (tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)));


--
-- Name: abac_policies tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.abac_policies FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: audit_logs tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.audit_logs FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: config_entries tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.config_entries FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[])) AND (NOT sensitive)));


--
-- Name: consent_records tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.consent_records FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: permission_policies tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.permission_policies FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: principal_roles tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.principal_roles FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (EXISTS ( SELECT 1
   FROM public.roles r
  WHERE ((r.id = principal_roles.role_id) AND (r.tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[])))))));


--
-- Name: roles tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.roles FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: tenants tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.tenants FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: usage_events tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.usage_events FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: webhook_deliveries tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.webhook_deliveries FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (EXISTS ( SELECT 1
   FROM public.webhook_events we
  WHERE ((we.id = webhook_deliveries.event_id) AND (we.tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[])))))));


--
-- Name: webhook_events tenant_subtree_read; Type: POLICY; Schema: public; Owner: postgres
--

CREATE POLICY tenant_subtree_read ON public.webhook_events FOR SELECT USING (((current_setting('app.tenant_scope'::text, true) = 'subtree'::text) AND (tenant_id = ANY (( SELECT public.stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))));


--
-- Name: tenants; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: usage_events; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;

--
-- Name: webhook_deliveries; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.webhook_deliveries ENABLE ROW LEVEL SECURITY;

--
-- Name: webhook_events; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

--
-- Name: webhooks; Type: ROW SECURITY; Schema: public; Owner: postgres
--

ALTER TABLE public.webhooks ENABLE ROW LEVEL SECURITY;

--
-- PostgreSQL database dump complete
--
