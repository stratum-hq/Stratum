---
"@stratum-hq/create": patch
---

A new PostgreSQL project checks and sets up its database with its own scripts.

- `npm run stratum:migrate` creates Stratum's tables, `npm run tenant:create` creates a
  tenant, and `npm run stratum:doctor` runs `stratum doctor` with the logins of `.env`.
  In the Prisma and Drizzle row-level security presets, it also checks the tables in `app`.
- Schema and database presets: `provisioned_tenants` has row-level security. The
  tenant helper reads the slug in a transaction that sets the tenant.
- Drizzle preset: the tables are in the `app` schema, and drizzle-kit changes only that
  schema. `npm run db:push` creates the tables, then applies `sql/rls.sql`. It exits
  with an error when `drizzle-kit push` does not finish.
