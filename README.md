<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/stratum-lockup.svg" />
    <img src="assets/brand/stratum-lockup-light.svg" alt="Stratum" width="220" />
  </picture>
</p>

<p align="center">
  <strong>Drop-in multi-tenancy for Node.js</strong>: tenant hierarchy, config inheritance, permissions, audit, and GDPR in one library.
</p>

<p align="center">
  <a href="https://github.com/stratum-hq/Stratum/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/stratum-hq/Stratum/ci.yml?branch=main&style=flat-square&label=ci&labelColor=3A2F26"></a>
  <a href="https://www.npmjs.com/package/@stratum-hq/lib"><img alt="npm version of @stratum-hq/lib" src="https://img.shields.io/npm/v/@stratum-hq/lib?style=flat-square&labelColor=3A2F26&color=FF5B1F"></a>
  <img alt="Node.js version" src="https://img.shields.io/node/v/@stratum-hq/lib?style=flat-square&labelColor=3A2F26&color=FF5B1F">
  <a href="https://github.com/stratum-hq/Stratum/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/stratum-hq/Stratum?style=flat-square&labelColor=3A2F26&color=FF5B1F"></a>
  <img alt="Databases: PostgreSQL, MongoDB, MySQL" src="https://img.shields.io/badge/databases-PostgreSQL%20%C2%B7%20MongoDB%20%C2%B7%20MySQL-FF5B1F?style=flat-square&labelColor=3A2F26">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/stratum-hq/Stratum?style=flat-square&labelColor=3A2F26&color=FF5B1F"></a>
</p>

<p align="center">
  <a href="https://stratum-hq.org/"><strong>Website</strong></a> ·
  <a href="https://docs.stratum-hq.org/"><strong>Docs</strong></a> ·
  <a href="https://docs.stratum-hq.org/playground/"><strong>Playground</strong></a> ·
  <a href="#quick-start"><strong>Quick start</strong></a>
</p>

```mermaid
flowchart LR
  core["@stratum-hq/lib<br/>or control-plane + sdk"] -->|tenants, config, audit| pg[("PostgreSQL")]
  core -->|tenant id| ad["adapters<br/>db-adapters · mongodb · mysql"]
  ad -->|scoped queries| pg
  ad -->|scoped queries| mongo[("MongoDB")]
  ad -->|scoped queries| mysql[("MySQL")]
```

## Why Stratum

Every SaaS team starts with `tenant_id` on every table. It works until the product needs more than a filter:

- An enterprise customer wants its own settings, so you hand-roll config tables with no inheritance.
- A compliance audit lands, and you scramble to add audit logging, data export, and purge.
- A large customer demands data isolation, and you migrate off shared tables to schema-per-tenant while it's live.

We built Stratum so none of those turn into a rewrite. Tenants are a tree in PostgreSQL, stored as a path of ids, with advisory locks around create and move. Config resolves root to leaf, and a parent can lock a key for its whole subtree. Permissions flow down the tree as LOCKED, INHERITED, or DELEGATED, with cascade revocation, and ABAC policies resolve deny-overrides-allow. You can start flat: an organization is just a root tenant, so you add children under it when you need them.

Around that core: three PostgreSQL isolation strategies (shared tables with RLS, schema-per-tenant, database-per-tenant) chosen per tenant, with parallel strategies for MongoDB and MySQL. There's also AES-256-GCM field encryption with key rotation, an audit log with before/after state, GDPR export (Article 20) and hard purge (Article 17), signed webhooks with retries and a dead letter queue, scoped API keys, and multi-region. We built it for B2B SaaS and MSP/MSSP products, where tenants nest.

## Requirements

- **Node.js 22.12 or later.**
- **PostgreSQL 16 or later**. Stratum needs no extension, and no superuser for one. Stratum's own tables always live here, even when your application data is in MongoDB or MySQL.
- **MongoDB 6.0 or later**, only for `@stratum-hq/mongodb`. Its `watchDeletes` change-stream option needs a replica set or a sharded cluster.
- **MySQL 8**, only for `@stratum-hq/mysql`.

## Install

> [!NOTE]
> This branch is Stratum 2.0, which is a release candidate. Install it with the tag `next`: `npm install @stratum-hq/lib@next pg`. Without the tag, npm installs 1.11, whose code and docs are at [v1.11.1](https://github.com/stratum-hq/Stratum/tree/v1.11.1).

```bash
npm install @stratum-hq/lib pg
```

To start a new project instead, `npx @stratum-hq/create my-app` scaffolds one with Docker and migrations (`--template express`, `fastify`, or `nextjs`). The other packages are in the [installation guide](https://docs.stratum-hq.org/getting-started/installation/#additional-packages).

## Quick start

Stratum uses two PostgreSQL logins. The **admin login** is for Stratum only: it creates the Stratum tables and reads them across tenants. The **application login** is for your own queries: row-level security applies to it, and it cannot write the Stratum tables. The [quick start in the docs](https://docs.stratum-hq.org/getting-started/quick-start/) has a `compose.yaml` that starts PostgreSQL and creates both logins with one command. For your own database, see [Set up the roles](https://docs.stratum-hq.org/guides/hardening-roles/#set-up-the-roles).

```js
import { Pool } from "pg";
import { Stratum } from "@stratum-hq/lib";

// The admin login: only Stratum uses it.
const adminPool = new Pool({ connectionString: process.env.DATABASE_ADMIN_URL });
// The application login: your queries use it, under row-level security.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// autoMigrate creates the Stratum tables on the first run.
const stratum = new Stratum({ adminPool, pool, autoMigrate: true });
await stratum.initialize();

// Create a parent tenant and a child tenant. A second run finds both.
const msp = await stratum.getTenantBySlug("northstar").catch(() =>
  stratum.createTenant({ name: "NorthStar MSP", slug: "northstar" }),
);
const client = await stratum.getTenantBySlug("client_alpha").catch(() =>
  stratum.createTenant({
    name: "Client Alpha",
    slug: "client_alpha",
    parent_id: msp.id,
  }),
);

// Set a value on the parent. The child inherits it.
await stratum.setConfig(msp.id, "max_seats", { value: 500 });
const config = await stratum.resolveConfig(client.id);
console.log(config.max_seats.value); // 500

await Promise.all([pool.end(), adminPool.end()]);
```

Save the program as `quickstart.mjs`, set the two connection strings, and run it:

```bash
export DATABASE_ADMIN_URL=postgres://stratum_admin:admin_dev@localhost:5432/app
export DATABASE_URL=postgres://stratum_app:app_dev@localhost:5432/app
node quickstart.mjs
```

`autoMigrate: true` creates Stratum's tables on the first `initialize()`. Pass each connection string as `connectionString`: a bare `new Pool()` reads only the `PG*` variables (`PGHOST`, `PGUSER`, `PGDATABASE`, and so on), not `DATABASE_URL`. `new Stratum()` throws an error without `adminPool`. Outside `NODE_ENV=development` or `test`, Stratum also refuses to start without `STRATUM_ENCRYPTION_KEY` and `STRATUM_HKDF_SALT`; see [environment variables](https://docs.stratum-hq.org/getting-started/installation/#environment-variables).

A parent can also lock a key:

```typescript
await stratum.setConfig(msp.id, "max_seats", { value: 500, locked: true });
const resolved = await stratum.resolveConfig(client.id);
// resolved.max_seats → { value: 500, inherited: true, locked: true, source_tenant_id: msp.id }
```

A locked key can't be overridden anywhere below the tenant that locked it.

## Packages

Start with one of these:

| Package | Use it for |
|---|---|
| [`@stratum-hq/lib`](https://docs.stratum-hq.org/packages/lib/) | The library, embedded in your Node.js process with no HTTP hop. |
| [`@stratum-hq/sdk`](https://docs.stratum-hq.org/packages/sdk/) | An HTTP client for the control plane, with an LRU cache and Express/Fastify middleware. |
| [`@stratum-hq/create`](https://docs.stratum-hq.org/packages/create/) | Scaffolding a new project: `npx @stratum-hq/create my-app`. |

The rest are on the [packages list](https://docs.stratum-hq.org/#packages): PostgreSQL ORM adapters, MongoDB and MySQL isolation, NestJS and Hono integrations, React admin components, the `stratum` CLI, cross-tenant test helpers, and the `@stratum-hq/compliance` kernel.

## How it works

There are two ways in. `@stratum-hq/lib` runs inside your process and talks to PostgreSQL directly. `@stratum-hq/control-plane` is a Fastify v5 REST API over the same library, with scoped API keys, OpenTelemetry spans, and per-key rate limits that use Redis when `REDIS_URL` is set. Your services reach it through `@stratum-hq/sdk`.

Either way, the adapters scope your own queries to the current tenant: RLS, schema, or database routing on PostgreSQL, and the equivalent strategies on MongoDB and MySQL. The data model is in [Core concepts](https://docs.stratum-hq.org/getting-started/concepts/).

## Running the demo

```bash
docker compose --profile demo up --build
```

This builds and starts PostgreSQL, the control plane, and an MSSP demo app with seeded tenants.

| Service | URL |
|---|---|
| Dashboard | http://localhost:3300 |
| API | http://localhost:3001 |
| Swagger | http://localhost:3001/api/docs |

## Documentation

Everything else is at [docs.stratum-hq.org](https://docs.stratum-hq.org/).

| Section | What's there |
|---|---|
| [Start](https://docs.stratum-hq.org/start/) | A wizard that builds the `npx @stratum-hq/create` command for your database, isolation strategy, ORM, and framework. |
| [Installation](https://docs.stratum-hq.org/getting-started/installation/) | Prerequisites, every package, database setup, and environment variables. |
| [Core concepts](https://docs.stratum-hq.org/getting-started/concepts/) | Tenant trees, config inheritance, delegation, isolation, and the architecture. |
| [Guides](https://docs.stratum-hq.org/guides/tenant-hierarchy/) | Hierarchy, config, permissions, ABAC, isolation, API keys, webhooks, GDPR, multi-region, and ORM setups. |
| [API reference](https://docs.stratum-hq.org/api/tenants/) | The control plane's REST routes. |
| [Playground](https://docs.stratum-hq.org/playground/) | Stratum in your browser, with no install. |
| [Roadmap](https://stratum-hq.org/blog/whats-next-for-stratum/) | What we're working on next. |

## Development

```bash
npm ci
npm run verify        # lint, typecheck, unit tests, build
npm run lint:secrets  # the secret scan CI runs
```

The unit tests need no database. The integration suites run against real PostgreSQL, MongoDB, and MySQL; the steps are in [CONTRIBUTING.md](CONTRIBUTING.md#running-tests). To run the docs site locally: `cd website && npm install && npm run dev`.

## Security

Please don't report vulnerabilities in public issues. [SECURITY.md](SECURITY.md) has the private reporting address and what to expect.

## License

MIT. See [LICENSE](LICENSE).
