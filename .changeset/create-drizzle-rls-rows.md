---
"@stratum-hq/create": patch
---

A new project with PostgreSQL, row-level security and Drizzle now reads and writes its own rows. Its tables are in the `app` schema, and `drizzle-kit push` changes only that schema, so it leaves Stratum's tables in `public` alone. Run `npm run db:push`, which pushes the tables and then applies the policies in `sql/rls.sql`.

For an existing project: create the schema `app` with the grants in the `init.sql` of a new project, run `ALTER TABLE notes SET SCHEMA app` for each of your tables, define them with `appSchema.table` in `src/schema.ts`, add `schemaFilter: ["app"]` to `drizzle.config.ts` before the next push, and apply a `sql/rls.sql` with `ENABLE`, `FORCE` and the `tenant_isolation` policy of each table as the superuser.
