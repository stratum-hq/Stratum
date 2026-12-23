-- Run one time as a superuser, on an empty database.
-- Replace both passwords before you use this outside your machine.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "ltree";

-- The control role of Stratum. Only its members read across tenants.
CREATE ROLE stratum_control NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT USAGE, CREATE ON SCHEMA public TO stratum_control;

-- The admin login. Stratum runs its migrations and its queries on it.
CREATE ROLE stratum_admin LOGIN PASSWORD 'stratum_dev' NOSUPERUSER NOBYPASSRLS;
GRANT stratum_control TO stratum_admin;
GRANT CONNECT, CREATE ON DATABASE :"DBNAME" TO stratum_admin;
GRANT USAGE, CREATE ON SCHEMA public TO stratum_admin;

-- The application login. Its own schema holds the Better Auth tables.
CREATE ROLE stratum_app LOGIN PASSWORD 'stratum_dev' NOSUPERUSER NOBYPASSRLS;
GRANT CONNECT ON DATABASE :"DBNAME" TO stratum_app;
GRANT USAGE ON SCHEMA public TO stratum_app;
CREATE SCHEMA stratum_app AUTHORIZATION stratum_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- A table of the application. Row-level security limits it to one tenant.
CREATE TABLE public.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.projects
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON public.projects TO stratum_app;
