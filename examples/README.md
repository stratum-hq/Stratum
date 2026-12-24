# Stratum Examples

Practical, runnable examples showing how to use Stratum in different scenarios.

Each example is self-contained. Install dependencies and run from inside its directory.

## Examples

| Example | Description |
|---------|-------------|
| [`quickstart.ts`](./quickstart.ts) | Minimal script: create a Pool, initialize Stratum with `autoMigrate`, build a tenant hierarchy, set and resolve config |
| [`flat-tenancy.ts`](./flat-tenancy.ts) | SaaS flat-tenancy with `createOrganization` / `listOrganizations`, with no parent/child hierarchy |
| [`with-express/`](./with-express/) | Express API with `@stratum-hq/sdk` middleware; tenant context resolved per request from a verified JWT claim |
| [`with-hono/`](./with-hono/) | Hono API with Hono's JWT middleware and `@stratum-hq/hono`; tenant resolved from a verified JWT claim |
| [`with-nextjs/`](./with-nextjs/) | Next.js 16 App Router; `proxy.ts` resolves tenants from a verified JWT or the subdomain, Server Components call Stratum directly |
| [`with-better-auth/`](./with-better-auth/) | Better Auth organization plugin; one organization is one tenant, taken from the active organization of the session |

## Prerequisites

- Node.js 22.12 or later
- PostgreSQL 16 or later, or Docker with Docker Compose 2.23.1 or later

## Two database logins

Each example uses two logins. The admin login is for Stratum only: it creates the Stratum tables and reads them across tenants. The application login is for your own queries: row-level security applies to it.

`compose.yaml` in this directory starts PostgreSQL and creates both logins:

```bash
cd examples
docker compose up -d --wait
export DATABASE_ADMIN_URL=postgres://stratum_admin:admin_dev@localhost:5432/app
export DATABASE_URL=postgres://stratum_app:app_dev@localhost:5432/app
```

`stratum_app` creates no table. Create your own tables as `postgres` (`DATABASE_SUPERUSER_URL=postgres://postgres:postgres_dev@localhost:5432/app`): `stratum_app` then reads and writes their rows.

For your own PostgreSQL, see [Set up the roles](https://docs.stratum-hq.org/guides/hardening-roles/#set-up-the-roles).

## Quick start

`quickstart.ts` and `flat-tenancy.ts` use the packages of this repository. Build them one time, then run a script from the root of the repository:

```bash
npm ci && npm run build
npx tsx examples/quickstart.ts
npx tsx examples/flat-tenancy.ts
```

You can run each script again.

## Installing dependencies for framework examples

Each framework example is a standalone project:

```bash
cd examples/with-express && npm install && npm run dev
cd examples/with-hono    && npm install && npm run dev
cd examples/with-nextjs  && npm install && npm run dev
cd examples/with-better-auth && npm install && npm run dev  # after setup.sql, see its README
```

## Environment variables

All examples read the following variables:

| Variable | Description | Default |
|----------|-------------|---------|
| `DATABASE_URL` | The application login | `postgres://localhost:5432/stratum_dev` in the Express and Hono examples |
| `DATABASE_ADMIN_URL` | The admin login of Stratum | None |
| `PORT` | HTTP listen port (framework examples) | `3000` |

The `with-express`, `with-hono` and `with-nextjs` examples also read:

| Variable | Description | Default |
|----------|-------------|---------|
| `JWT_SECRET` | HS256 key that verifies the bearer token. Generate one with `openssl rand -hex 32`. | None: `with-express` and `with-hono` do not start without it |

The `with-express` example also reads:

| Variable | Description | Default |
|----------|-------------|---------|
| `STRATUM_CONTROL_PLANE_URL` | URL of the Stratum control plane | `http://localhost:3001` |
| `STRATUM_API_KEY` | API key for the control plane | `sk_live_dev` |

The `with-nextjs` example also reads:

| Variable | Description | Default |
|----------|-------------|---------|
| `ROOT_DOMAIN` | Base domain for subdomain tenant routing | `app.example.com` |

The `with-better-auth` example has its own `setup.sql`, and needs these:

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | The application login, with no default |
| `DATABASE_ADMIN_URL` | The admin login of Stratum |
| `BETTER_AUTH_SECRET` | Signs the session cookie. Generate one with `openssl rand -hex 32`. |
| `BETTER_AUTH_URL` | The public URL of the server |

## Key concepts

### Tenant hierarchy vs flat tenancy

Stratum supports two patterns:

- **Hierarchy** (`createTenant` with `parent_id`): MSPs, agencies, or any product
  where tenants contain sub-tenants. Config values set on a parent are inherited
  by all descendants.

- **Flat** (`createOrganization`): standard SaaS where every customer is a
  top-level organization with no parent. Config is set directly per-org.

### Config inheritance

`resolveConfig(tenantId)` returns the merged config for a tenant, walking up the
ancestor chain. Child config values override parent values unless the parent marks
a key as `locked: true`.

### Tenant resolution in HTTP servers

The Express, Hono and Next.js examples read the tenant from a verified JWT claim. A client can
set any request header, so a tenant ID read from a client header lets the
caller choose any tenant.

The SDK middleware (`@stratum-hq/sdk`) resolves the tenant from the request in
this order:
1. The verified JWT claim (`jwtClaimPath`, default `tenant_id`), when `jwtSecret`
   or `jwtVerify` is configured. A bearer token that fails verification gets `401`.
2. The `X-Tenant-ID` header. When `jwtSecret` or `jwtVerify` is configured, the
   SDK reads this header only if `trustTenantHeader: true` is set.
3. Custom resolvers (if provided)

Set `trustTenantHeader: true` only when a gateway you control sets the tenant
header and removes any copy the client sent.
