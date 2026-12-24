---
"@stratum-hq/create": patch
---

A new project with PostgreSQL, row-level security and Drizzle now reads and writes its own rows. Its tables are in the `app` schema, and `drizzle-kit push` changes only that schema, so it leaves Stratum's tables in `public` alone. Run `npm run db:push`, which pushes the tables and then applies the policies in `sql/rls.sql`.

To correct an existing project, do these steps in this order. Run the commands in the project directory, while the database of `docker compose` runs. The commands run `psql` as the superuser. With another database, run the same SQL as the superuser of `DATABASE_SUPERUSER_URL`, and write the name of your application login in place of `:"app"`.

1. Back up the database.

   ```bash
   docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > backup.sql
   ```

2. Create the schema `app`, and give the application login its rights.

   ```bash
   docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -v app="${POSTGRES_USER}_app" -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   CREATE SCHEMA app;
   GRANT USAGE ON SCHEMA app TO :"app";
   ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app";
   ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE, SELECT ON SEQUENCES TO :"app";
   SQL
   ```

3. Move your tables to the schema `app`. A moved table keeps its rows and the grants of the application login, so it needs no new `GRANT`. Move only your own tables, not the tables of Stratum.

   ```bash
   docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   ALTER TABLE public.notes SET SCHEMA app;
   SQL
   ```

4. In `src/schema.ts`, add these lines above the first table. The `export` is necessary: without it, `drizzle-kit` does not see the schema and proposes to delete it with its tables.

   ```ts
   import { pgSchema } from "drizzle-orm/pg-core";

   export const appSchema = pgSchema("app");
   ```

5. In `src/schema.ts`, define each of your tables with `appSchema.table`. For `notes`, replace the line `export const notes = pgTable(` with this line.

   ```ts
   export const notes = appSchema.table(
   ```

   If your own SQL names `notes`, write `app.notes` there.

6. In `drizzle.config.ts`, add this line below `dialect: "postgresql",`.

   ```ts
     schemaFilter: ["app"],
   ```

7. Create `sql/rls.sql`, with these statements for each of your tables.

   ```bash
   mkdir -p sql && cat > sql/rls.sql <<'SQL'
   ALTER TABLE app.notes ENABLE ROW LEVEL SECURITY;
   ALTER TABLE app.notes FORCE ROW LEVEL SECURITY;
   DROP POLICY IF EXISTS tenant_isolation ON app.notes;
   CREATE POLICY tenant_isolation ON app.notes
     USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
     WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
   SQL
   ```

8. Push the schema, then apply `sql/rls.sql`. If `drizzle-kit` proposes to delete anything, answer no and stop. Run these two commands again after each change of `src/schema.ts`.

   ```bash
   node --env-file=.env node_modules/drizzle-kit/bin.cjs push
   ```

   ```bash
   docker compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < sql/rls.sql
   ```
