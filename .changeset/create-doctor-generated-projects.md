---
"@stratum-hq/create": patch
---

`stratum doctor` passes on a new PostgreSQL project after the setup steps of its README.

- Schema and database presets: `provisioned_tenants` has row-level security. The
  tenant helper reads the slug in a transaction that sets the tenant.
- Row-level security presets: `npm run stratum:migrate` creates Stratum's tables, and
  `.env.example` has the key material of `@stratum-hq/lib`.
- Drizzle preset: `npm run db:push` creates the tables, then applies `sql/rls.sql`. The
  generated app now reads and writes the rows of its tenant.
