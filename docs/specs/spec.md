---
name: Stratum 2.0
slug: stratum-2-0
repo: stratum-hq/Stratum
status: approved
spec_version: 2
created: 2026-12-23
approved: 2026-12-23
html_generated: null
branch_model: trunk
visibility: public
features:
  - id: foundation
    file: features/00-foundation.md
  - id: tenant-by-host
    file: features/01-tenant-by-host.md
  - id: readiness
    file: features/02-readiness.md
  - id: schema
    file: features/03-schema.md
  - id: role-model-only
    file: features/04-role-model-only.md
  - id: platforms
    file: features/05-platforms.md
  - id: prisma-and-names
    file: features/06-prisma-and-names.md
  - id: release
    file: features/07-release.md
---

# Stratum 2.0

## Overview

Stratum 2.0 is a smaller Stratum. It completes the removals that the 1.x code and docs already announce. It stops the support of platforms that their vendors no longer maintain. It no longer needs the PostgreSQL extensions `ltree` and `uuid-ossp`.

The work has two releases. **1.11** adds four small features and warns about everything that 2.0 removes. **2.0** removes it. An application needs no more code changes for 2.0 when it runs on 1.11 without a warning, passes the type check with 2.0, and passes `stratum doctor --target 2.0`.

The library has few users today. A breaking change costs less now than later.

## Terms

| Term | Part of speech | Meaning | Do not use |
|---|---|---|---|
| tenant | noun | A node of the tenant tree. | customer, organization (except in the Better Auth guide) |
| admin login | noun | The database login behind `adminPool` and `DATABASE_ADMIN_URL`. It is a member of the control role. | superuser, owner |
| application login | noun | The database login behind `pool` and `DATABASE_URL`. | app user |
| control role | noun | The NOLOGIN role that the policies on the Stratum tables name. Default name: `stratum_control`. | admin role |
| legacy path | noun | Access across tenants through the setting `app.bypass_rls`. | bypass mode |
| legacy switch | noun | The row in `stratum_security` that opens or closes the legacy path. | flag |
| legacy key hash | noun | The unkeyed SHA-256 hash of an API key (`hash_version = 1`). | old key |
| Stratum tables | noun | The tables that the Stratum migrations create. | system tables |
| new database | noun | A schema without the table `tenants`. | fresh install |
| existing database | noun | A schema that a 1.x release migrated. | old database |
| 2.0 migration | noun | The one migration file that changes a 1.11 schema to the 2.0 schema. | upgrade script |
| baseline file | noun | The one file that creates the 2.0 schema in a new database. | init script |
| base domain | noun | A domain under which each tenant has a subdomain. | root domain |
| custom domain | noun | A domain that belongs to one tenant, for example `portal.example.com`. | vanity domain |
| frozen package | noun | `@stratum-hq/mysql` or `@stratum-hq/mongodb`. | deprecated package |

## Goals

1. An existing database that is on 1.11 and passes `stratum doctor --target 2.0` migrates to 2.0 in one run, and keeps all its data.
2. A new database needs no PostgreSQL extension.
3. No session setting gives access across tenants in the Stratum tables.
4. CI tests the lowest and the two highest PostgreSQL major versions, and each Node.js major version, that the docs claim.
5. 2.0.0 is on npm before 2027-04-01.

## Non-goals

- New database adapters: SQL Server, ClickHouse, DuckDB, SQLite, Kysely, MikroORM.
- Support for Aurora DSQL or Nile. They have no row-level security policies.
- A support claim for CockroachDB, Bun, Deno or edge runtimes.
- An MCP or agent-identity package.
- Users, members or invitations. The Better Auth guide covers them.
- A change of the module format. Each package keeps CommonJS or ESM as in 1.x.
- A signed tenant context.
- New features in a frozen package.

## Users & personas

| Persona | Needs |
|---|---|
| Application developer | Knows before the upgrade what breaks. Finds each replacement in one guide. |
| Database operator | Runs the 2.0 migration one time. Gets a clear refusal, and no partial change, when the database is not ready. |
| New user | Starts on a managed PostgreSQL without extension privileges. |
| Maintainer | Can release 1.x fixes while 2.0 work continues. |

## Feature map

| Feature | File | Epic | Release |
|---|---|---|---|
| Foundation | [00](features/00-foundation.md) | Epic 0: Foundation | 1.x |
| Tenant lookup by host | [01](features/01-tenant-by-host.md) | Epic 1: Tenant lookup by host | 1.11 |
| 2.0 readiness and guides | [02](features/02-readiness.md) | Epic 2: Readiness and guides | 1.11 |
| 2.0 schema | [03](features/03-schema.md) | Epic 3: 2.0 schema | 2.0 |
| Role model only | [04](features/04-role-model-only.md) | Epic 4: Role model only | 2.0 |
| Platforms | [05](features/05-platforms.md) | Epic 5: Platforms | 2.0 |
| Prisma and removed names | [06](features/06-prisma-and-names.md) | Epic 6: Prisma and removed names | 2.0 |
| Release | [07](features/07-release.md) | Epic 7: Release | 2.0 |

This spec has no mockups, because it changes no screen.

## Architecture & stack

```mermaid
flowchart LR
  App[Application] -->|pool: application login| DB[(PostgreSQL 16 to 19)]
  App --> Lib["@stratum-hq/lib"]
  Lib -->|adminPool: admin login| DB
  SDK["@stratum-hq/sdk"] -->|HTTP| CP["@stratum-hq/control-plane"]
  App --> SDK
  CP --> Lib
  CLI["@stratum-hq/cli"] -->|admin login| DB
  CLI -->|application login| DB
```

2.0 keeps this structure. It removes one edge: the library and the CLI no longer use the application login to reach the Stratum tables across tenants.

| Component | 2.0 state |
|---|---|
| Runtime | Node.js 22.12 or later. 22.12 is the first 22.x release that loads ES modules through `require()` without a flag. |
| Database | PostgreSQL 16 to 19. |
| Repository | npm workspaces, Turborepo, changesets. No change. |
| Release | An annotated tag on `main` starts `publish.yml`. Two changes: the `next` tag of [Foundation](features/00-foundation.md), and Node.js 22.12 or later for `release/2.0`. |

### Versions

- `core`, `lib`, `db-adapters`, `sdk`, `control-plane`, `hono`, `nestjs` and `react` become 2.0.0.
- `cli`, `create`, `compliance` and `test-utils` are below 1.0. They get a minor release.
- The frozen packages get a minor release with only the changes that this spec names. They are outside the 2.0 compatibility promise.
- `@stratum-hq/stratum` does not change.
- The release tag is `v2.0.0`.

## Data model

```mermaid
erDiagram
  tenants ||--o{ tenants : "parent_id"
  tenants ||--o{ tenant_domains : "tenant_id"
  tenants ||--o{ api_keys : "tenant_id"
  tenants {
    uuid id PK
    uuid parent_id FK
    text ancestry_path
    int depth
    text slug
  }
  tenant_domains {
    uuid id PK
    uuid tenant_id FK
    text domain
    timestamptz verified_at
    timestamptz created_at
  }
  api_keys {
    uuid id PK
    uuid tenant_id FK
    int hash_version
  }
```

| Entity | Change | Release |
|---|---|---|
| `tenant_domains` | New table. See [Tenant lookup by host](features/01-tenant-by-host.md). | 1.11 |
| `tenants.ancestry_ltree` | Removed, with its index and its two triggers. | 2.0 |
| `stratum_security` | Removed, with the function `stratum_legacy_bypass()`. | 2.0 |
| UUID defaults | `gen_random_uuid()` replaces `uuid_generate_v4()`. Existing IDs do not change. | 2.0 |

## Cross-cutting concerns

- **Authorization.** The HTTP scopes (`read`, `write`, `admin`), the requirement `operator` (a global API key with `admin`) and the tenant scope of an API key do not change. New endpoints follow them.
- **Errors.** New code uses the error classes of `@stratum-hq/core`. The deprecated copy fields in HTTP error bodies stay in 2.0.
- **HTTP API.** The path prefix stays `/api/v1`. A 1.11 SDK works with a 2.0 control plane, and a 2.0 SDK works with a 1.11 control plane.
- **Warnings.** Each deprecation warning uses `process.emitWarning` or the logger, appears one time per process, and names the replacement.
- **Security.** This repository is public. An issue, a commit or a test name must not describe an unfixed vulnerability. `SECURITY.md` has the private route.
- **Dependencies.** A pull request that adds a dependency says why.

## Environments & config

| Variable | 1.11 | 2.0 |
|---|---|---|
| `DATABASE_ADMIN_URL` | Optional, with a warning | Required by the control plane, and by each CLI command that reads the Stratum tables across tenants |
| `STRATUM_ALLOW_LEGACY_KEY_HASHES` | Default `true` | Default `false` |
| `DATABASE_URL`, `STRATUM_CONTROL_ROLE`, `STRATUM_API_KEY_HMAC_SECRET` | No change | No change |

## Testing strategy

- A unit test covers each option, warning and error text.
- An integration test on a real PostgreSQL covers each change of SQL, schema or role. A unit test with a mock pool is not sufficient evidence for these.
- The upgrade tests of [Foundation](features/00-foundation.md) run on each pull request into `release/2.0`.
- A security test must fail on the code before the change.
- A change is done when `npm run verify` and the integration suites exit with 0, and a changeset exists.

## Epics

### Epic 0: Foundation
- Goal: CI tests the target platforms, and the repository can hold 1.x and 2.0 work at the same time.
- Features: `features/00-foundation.md`
- Exit criteria: the CI matrix is green on `main`. An upgrade test migrates a stored 1.x database.

### Epic 1: Tenant lookup by host
- Goal: an application finds the tenant from the request host.
- Features: `features/01-tenant-by-host.md`
- Depends on: Epic 0
- Exit criteria: the acceptance criteria of the feature pass on `main`.

### Epic 2: Readiness and guides
- Goal: 1.11 tells each user what to change before 2.0.
- Features: `features/02-readiness.md`
- Depends on: Epic 0, Epic 1
- Exit criteria: 1.11.0 is on npm.

### Epic 3: 2.0 schema
- Goal: one migration changes a 1.11 schema to the 2.0 schema, or changes nothing.
- Features: `features/03-schema.md`
- Depends on: Epic 2
- Exit criteria: the upgrade tests pass from each starting point, on a server where the two extensions are not available for new databases.

### Epic 4: Role model only
- Goal: only the control role gives access across tenants.
- Features: `features/04-role-model-only.md`
- Depends on: Epic 3
- Exit criteria: no 2.0 code uses the legacy path.

### Epic 5: Platforms
- Goal: the packages accept only versions that CI tests.
- Features: `features/05-platforms.md`
- Depends on: Epic 3
- Exit criteria: each peer range has a test at its lowest and its highest major version.

### Epic 6: Prisma and removed names
- Goal: Prisma 7 and 8 have a tested path, and the deprecated names are gone.
- Features: `features/06-prisma-and-names.md`
- Depends on: Epic 3
- Exit criteria: the type check fails for each removed name.

### Epic 7: Release
- Goal: 2.0.0 is on npm with a tested upgrade path.
- Features: `features/07-release.md`
- Depends on: Epic 3, Epic 4, Epic 5, Epic 6
- Exit criteria: `npm view @stratum-hq/lib version` prints `2.0.0`.

## Milestones

| Milestone | Content | Shippable means |
|---|---|---|
| 1.11 | Epics 0, 1, 2 | A minor release that breaks nothing |
| 2.0.0-rc.1 | Epics 3, 4, 5, 6 | On npm under the tag `next`. `latest` stays on 1.11. |
| 2.0.0 | Epic 7 | On npm under the tag `latest` |

If 2.0.0 is not on npm on 2027-03-31, the Node.js minimum becomes 24, because support for Node.js 22 ends on 2027-04-30.

## Assumptions

1. The removal of driver 6 from `@stratum-hq/mongodb` also removes Mongoose 8, because Mongoose 8 uses driver 6.
2. Stratum never drops a PostgreSQL extension, because other objects in the database can use it.
3. 2.0 has no down migration. The way back is a backup.
4. A subdomain uses `-` where the tenant slug uses `_`, because a host name cannot contain `_`.
5. The application proves the ownership of a custom domain. Stratum stores the result.
6. 2.0 accepts only a database on 1.11. An older database goes through 1.11 first. This extends the order in the hardening guide. The cost: a user on 1.0 to 1.10 does two upgrades. The upgrade tests start from every 1.x schema and follow this path.
7. The frozen packages also get the Node.js minimum of 22.12.
8. CI tests the frozen packages on MySQL 8.4 and MongoDB 8, because support for MySQL 8.0 ended in April 2026 and support for MongoDB 7 ends in 2027.
9. A release candidate is on npm before 2.0.0. The maintainer decides for how long.
10. The epics for the schema, the role model, the platforms and the names are separate, because one epic has at most six issues.

## Risks & open questions

The maintainer answered these questions on 2026-12-23. No question is open.

| # | Question | Effect | Decision |
|---|---|---|---|
| Q1 | After 2.0 work is on `main`, can a 1.x fix be tagged on a branch `1.x`? | Security fixes for 1.x between the first release candidate and 2.0.0 | No. The release rules accept only tags on `main`. 2.0 work stays on `release/2.0` until the release candidate. The library has almost no users on 1.x. |
| Q2 | Does 1.x get security fixes after 2.0.0, and for how long? | `SECURITY.md` | No. Only the latest minor release line gets fixes. |
| Q3 | Only `deleteTenant` emits the webhook event and the audit action `tenant.deleted`. What does `DELETE /api/v1/tenants/:id` emit when `deleteTenant` is gone? | Webhook subscribers | The endpoint continues to emit `tenant.deleted`. |

Risks:

- **The 2.0 migration changes policies and triggers on live tables.** It takes exclusive locks. The upgrade tests and the preconditions in Epic 3 limit the risk.
- **Peer packages publish new major versions before the release.** Epic 5 checks the ranges again at the release candidate.

## Issue map

| Epic | Issue | Sub-issues |
|---|---|---|
| Foundation | #649 | #657, #658, #659, #660, #661 |
| Tenant lookup by host | #650 | #662, #663, #664, #665, #666, #667 |
| Readiness and guides | #651 | #668, #669, #670, #671, #672, #673 |
| 2.0 schema | #652 | #674, #675, #676, #677, #678, #679 |
| Role model only | #653 | #680, #681, #682, #683, #684 |
| Platforms | #654 | #685, #686, #687, #688, #689 |
| Prisma and removed names | #655 | #690, #691, #692, #693 |
| Release | #656 | #694, #695, #696, #697, #698, #744, #762, #770 |

| Requirement | Issues |
|---|---|
| FR-foundation-1 | #657 |
| FR-foundation-2 | #658 |
| FR-foundation-3 | #658 |
| FR-foundation-4 | #658 |
| FR-foundation-5 | #659 |
| FR-foundation-6 | #660 |
| FR-foundation-7 | #661 |
| FR-foundation-8 | #661 |
| FR-foundation-9 | #661 |
| FR-tenant-by-host-1 | #662 |
| FR-tenant-by-host-2 | #662 |
| FR-tenant-by-host-3 | #662 |
| FR-tenant-by-host-4 | #662 |
| FR-tenant-by-host-5 | #662 |
| FR-tenant-by-host-6 | #663 |
| FR-tenant-by-host-7 | #663 |
| FR-tenant-by-host-8 | #663 |
| FR-tenant-by-host-9 | #665 |
| FR-tenant-by-host-10 | #665 |
| FR-tenant-by-host-11 | #666 |
| FR-tenant-by-host-12 | #664 |
| FR-tenant-by-host-13 | #664 |
| FR-tenant-by-host-14 | #664 |
| FR-tenant-by-host-15 | #667 |
| FR-tenant-by-host-16 | #665 |
| FR-tenant-by-host-17 | #666 |
| FR-readiness-1 | #668 |
| FR-readiness-2 | #669 |
| FR-readiness-3 | #669 |
| FR-readiness-4 | #669 |
| FR-readiness-5 | #670 |
| FR-readiness-6 | #672 |
| FR-readiness-7 | #673 |
| FR-readiness-8 | #673 |
| FR-readiness-9 | #671 |
| FR-schema-1 | #674 |
| FR-schema-2 | #674 |
| FR-schema-3 | #675, #676 |
| FR-schema-4 | #677 |
| FR-schema-5 | #675 |
| FR-schema-6 | #677 |
| FR-schema-7 | #675 |
| FR-schema-8 | #675 |
| FR-schema-9 | #676 |
| FR-schema-10 | #676 |
| FR-schema-11 | #676 |
| FR-schema-12 | #676 |
| FR-schema-13 | #678 |
| FR-schema-14 | #679 |
| FR-schema-15 | #678 |
| FR-role-model-only-1 | #680 |
| FR-role-model-only-2 | #680 |
| FR-role-model-only-3 | #681 |
| FR-role-model-only-4 | #681 |
| FR-role-model-only-5 | #682 |
| FR-role-model-only-6 | #683 |
| FR-role-model-only-7 | #683 |
| FR-role-model-only-8 | #682 |
| FR-role-model-only-9 | #681 |
| FR-role-model-only-10 | #684 |
| FR-platforms-1 | #685 |
| FR-platforms-2 | #685 |
| FR-platforms-3 | #686 |
| FR-platforms-4 | #687, #688, #689 |
| FR-platforms-5 | #687, #688, #689 |
| FR-prisma-and-names-1 | #690 |
| FR-prisma-and-names-2 | #691 |
| FR-prisma-and-names-3 | #692 |
| FR-prisma-and-names-4 | #692, #693 |
| FR-prisma-and-names-5 | #693 |
| FR-release-1 | #694 |
| FR-release-2 | #694 |
| FR-release-3 | #695 |
| FR-release-4 | #695 |
| FR-release-5 | #696 |
| FR-release-6 | #696 |
| FR-release-7 | #697 |
| FR-release-8 | #698 |
| FR-release-9 | #698 |

## Changelog

- 2026-12-23: first version, from the 2.0 plan that the maintainer approved on this date.
- 2026-12-23: review round 1. One migration with all preconditions first, a path through 1.11 for older databases, upgrade tests from every 1.x schema, stricter rules for custom domains, and smaller epics.
- 2026-12-23: review round 2. The readiness checks and the preconditions are the same, 1.11 does not change a 2.0 schema, and databases with an old migration name are accepted.
- 2026-12-23: approved, on the maintainer's instruction to approve it after a clean independent review. Q1 to Q3 stay open with their defaults.
- 2026-12-23: the maintainer answered Q1, Q2 and Q3 with their defaults. There is no `1.x` branch, and 1.x gets no fixes after 2.0.0. The maintainer also decided that 2.0 does not change the login database of `@stratum-hq/mongodb` (#624).
- 2026-12-23: the code has no class `ConflictError`. Tenant lookup by host uses `TenantDomainConflictError` and `TenantDomainNotFoundError`, and names the errors for an inactive tenant and for a key with a tenant scope.
- 2026-12-23: the readiness check for legacy key hashes fails when `STRATUM_API_KEY_HMAC_SECRET` is not set and an active key has a legacy hash. Before, it passed.
- 2026-12-23: the readiness checks and the preconditions are more exact, after three independent checks of #669: when the control role is applied, which objects need the correct owner, which names in `_migrations` are from Stratum, and which schemas are Stratum schemas.
- 2026-12-23: the guard for 2.0 schemas also needs that `tenants` has no column `ancestry_ltree`, and the PostgreSQL patch table includes version 15. Both come from the combined review of Epic 2.
- 2026-12-23: Epic 3 is built. The preconditions of the 2.0 migration have two more rows, the CLI of 2.0 has no readiness checks, and tenant schemas migrate one after the other.
- 2026-12-23: Epic 4 is built. `stratum doctor` fails when the setup does not isolate tenants, the four checks use one definition of a safe application login (#746), `purgeTenant` reports an unknown tenant (#741), and the search of AC2 permits the code that compares a 1.x schema.
- 2026-12-24: Epic 5 is built. Knex starts at 3.0.1, because 3.0.0 does not load. CI reads the peer rows from `scripts/peer-rows.json`. The ranges of `@stratum-hq/core` and `@stratum-hq/sdk` move to #696.
- 2026-12-24: Epic 6 is built. The Prisma adapters have no peer range, and two of them need the option `driverAdapter`. The Prisma 8 recipe needs a newer Node.js than Stratum. `stratum init` and `stratum scaffold prisma` write Prisma 7 clients.
- 2026-12-24: the first part of Epic 7 is built: the guide "Upgrade to 2.0" (#694) and the list of public exports (#695). It also has three additions. A new PostgreSQL project sets up and checks its database with its own scripts (#744). In the Docker setups, the application login owns no table (#762). `stratum doctor` checks the login and the role of a session (#770). The release candidate, the recorded upgrade and 2.0.0 follow (#696, #697, #698).
- 2026-12-24: the maintainer removed the wait of 14 days between the release candidate and 2.0.0 (FR-release-6), because the library has almost no users who can test the candidate. 2.0.0-rc.1 is on npm (#696), and the recorded upgrade of two 1.11 projects to it passed (#697). 2.0.0 follows (#698).
