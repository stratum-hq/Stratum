---
id: prisma-and-names
feature: Prisma and removed names
epic: "Epic 6: Prisma and removed names"
status: built
issues: [690, 691, 692, 693]
mockups: []
---

## Purpose

Prisma 8 removed the function that the Prisma adapter needs. 2.0 supports Prisma 7 with the adapter and Prisma 8 with a recipe. 2.0 also removes the names that 1.x deprecates.

## User stories

- As an application developer on Prisma 8, I want a tested way to isolate tenants.
- As an application developer, I want the type check to find each removed name.

## Functional requirements

- FR-prisma-and-names-1: The Prisma adapters support Prisma 7 only.
- FR-prisma-and-names-2: The Prisma guide contains a recipe for Prisma 8.
- FR-prisma-and-names-3: `@stratum-hq/db-adapters` has no Sequelize adapter.
- FR-prisma-and-names-4: The names in the table "Removed names" do not exist.
- FR-prisma-and-names-5: `DELETE /api/v1/tenants/:id` has the same response, webhook event and audit action as in 1.11.

## User flows

```mermaid
flowchart TD
  A[Type check with 2.0] --> B{Removed name in use?}
  B -->|yes| C[Migration guide: use the replacement]
  C --> A
  B -->|no| D{Prisma version}
  D -->|7| E[Adapter]
  D -->|8| F[Recipe]
  D -->|5 or 6| G[Upgrade to Prisma 7 first]
  G --> E
```

1. The developer runs the type check. It reports each removed name.
2. The migration guide names the replacement.
3. A project on Prisma 7 keeps the adapter. A project on Prisma 8 uses the recipe.
4. A project on Prisma 5 or 6 upgrades to Prisma 7, or stays on Stratum 1.11.

## Screens & states

None.

## Behaviour rules

### Prisma

- `PrismaAdapter`, `SchemaPrismaAdapter` and `DatabasePrismaAdapter` accept a Prisma 7 client. A client without `$extends` gets an error that names Prisma 7 and links the recipe. `PrismaAdapter` cannot tell a Prisma 5 or 6 client from a Prisma 7 client, so the migration guide says to upgrade first.
- `SchemaPrismaAdapter` and `DatabasePrismaAdapter` need the option `driverAdapter`.
- Each statement of a tenant client of `SchemaPrismaAdapter` runs with `search_path` set to the tenant schema, also raw SQL. `DatabasePrismaAdapter` does the same when the URL has a `schema` parameter. A statement outside a transaction takes four round trips.
- `@stratum-hq/db-adapters` declares no peer range for Prisma, because the adapters do not import it. CI runs the isolation tests with Prisma 7.0.0 and the latest 7.
- The recipe for Prisma 8 sets the tenant in a transaction and runs the queries on this transaction. It uses only the documented API: <https://www.prisma.io/docs/orm>. A test in CI runs the code of the recipe against a real PostgreSQL with row-level security. Prisma 8 needs Node.js 22.18, 24.11 or 26, which is more than the minimum of Stratum.
- `@stratum-hq/create` generates Prisma 7 projects.

### Removed names

| Name | Package | Replacement |
|---|---|---|
| `TenantEvent.TENANT_PURGED` (`tenant.purged`) | core | None. It never fired. |
| `SUPPORTED_ISOLATION_STRATEGIES_V1` | core | `SUPPORTED_ISOLATION_STRATEGIES` |
| `drizzleWithTenantScope` | db-adapters | `drizzleWithTenant` |
| `withSchemaTenant` | db-adapters | `SchemaPrismaAdapter` |
| `SequelizeAdapter`, `sequelizeWithTenantScope` | db-adapters | The transaction pattern in the migration guide |
| `createTenantView`, `dropTenantView`, `setTenantSession` | mysql | The scoped methods of the shared adapter |
| `deleteTenant` | lib, sdk | `archiveTenant` or `purgeTenant` |

- A test in CI runs the Sequelize pattern from the text of the migration guide. The guide says that PostgreSQL does not apply row-level security to `TRUNCATE`.
- `warnDeprecated` of `core` stays, because it is a public export for later deprecations.
- [2.0 schema](03-schema.md) removes `tenant.purged` from the stored webhooks.
- The audit action `tenant.purged` stays. `purgeTenant` writes it.
- `DELETE /api/v1/tenants/:id` stays. It archives the tenant, returns 204, and emits the webhook event and the audit action `tenant.deleted`, as in 1.x (see Q3 in `spec.md`). For this, the class `Stratum` keeps one method that has the tag `@internal` and is not in the docs. Only the control plane calls it.

## Data touched

None.

## Interfaces

- Exports of `core`, `lib`, `sdk`, `db-adapters` and `mysql`
- `packages/control-plane/src/routes/tenants.ts`
- `website/src/content/docs/guides/prisma-rls.mdx`

## Edge cases & failures

- A request creates or updates a webhook with `tenant.purged` in 2.0: HTTP 400.
- A 1.11 SDK calls `deleteTenant` on a 2.0 control plane: it works, because the endpoint stays.
- The adapter gets a Prisma 8 client: the error of FR-1, before any query.

## Acceptance criteria

- AC1 (FR-1): the isolation tests pass with Prisma 7. A client without `$extends` gets the error.
- AC2 (FR-2): the test of the Prisma 8 recipe shows that tenant A cannot read or change a row of tenant B.
- AC3 (FR-3, FR-4): for each removed name, an import or a property access fails the type check.
- AC4 (FR-5): the endpoint returns 204. A webhook for `tenant.deleted` gets one delivery, and the audit log has one entry `tenant.deleted`.

## Out of scope

- A new adapter for Prisma 8.
- Sequelize 7.

## Open questions

None. The maintainer decided Q3 in `spec.md` on 2026-12-23.
