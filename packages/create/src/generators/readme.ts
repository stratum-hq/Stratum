import type { StackPreset } from "../matrix.js";
import { importsStratumLib } from "./db-setup.js";

export function generatePresetReadme(projectName: string, preset: StackPreset): string {
  const dbStartCmd = getDbStartInfo(preset);
  const dbSetupNote = getDbSetupNote(preset) + getStratumTablesNote(preset) + getDoctorNote(preset);

  return `# ${projectName}

A multi-tenant application built with [Stratum](https://github.com/stratum-hq/Stratum).

**Stack:** ${preset.database} + ${preset.strategy} strategy + ${preset.orm} + ${preset.framework === "none" ? "no framework" : preset.framework}

## Getting started

### 1. Start the database

\`\`\`bash
docker compose up -d
\`\`\`
${dbStartCmd}

### 2. Configure environment

\`\`\`bash
cp .env.example .env
# Edit .env with your database credentials and Stratum API key
\`\`\`
${importsStratumLib(preset) ? KEY_NOTE : ""}
### 3. Install dependencies

\`\`\`bash
npm install
\`\`\`
${dbSetupNote}

### 4. Run the app

\`\`\`bash
npm run dev
\`\`\`

## Multi-tenancy

This project uses Stratum for hierarchical multi-tenancy with the **${preset.strategy}** isolation strategy:

${getStrategyDescription(preset)}

See the [Stratum docs](https://github.com/stratum-hq/Stratum) for full reference.
`;
}

const KEY_NOTE = `
\`.env.example\` has random values for \`JWT_SECRET\`, \`STRATUM_ENCRYPTION_KEY\` and \`STRATUM_HKDF_SALT\`. Production requires the two \`STRATUM_\` values. Use other values for each environment. Do not lose the encryption key: the encrypted data needs it.
`;

function getDbStartInfo(preset: StackPreset): string {
  switch (preset.database) {
    case "postgres":
      return "\nThis starts PostgreSQL 16 on port 5432.\n";
    case "mongodb":
      return "\nThis starts MongoDB 8 on port 27017.\n";
    case "mysql":
      return "\nThis starts MySQL 8 on port 3306.\n";
  }
}

function getDbSetupNote(preset: StackPreset): string {
  if (preset.database === "postgres" && (preset.strategy === "schema" || preset.strategy === "database")) {
    return getProvisioningNote(preset);
  }
  if (preset.database === "mysql") {
    return preset.strategy === "shared" ? getMysqlSharedNote(preset) : getMysqlProvisioningNote(preset);
  }
  if (preset.database === "mongodb") {
    return getMongoProvisioningNote(preset);
  }
  if (preset.orm === "prisma") {
    if (preset.database === "postgres") {
      return `
### 3b. Create the tables

\`\`\`bash
npx prisma generate
npm run db:push
\`\`\`

\`npx prisma generate\` writes the Prisma 7 client to \`src/generated/prisma\`, which \`src/stratum-prisma.ts\` imports. Run it again after each change to \`prisma/schema.prisma\`. The Prisma CLI reads the connection URL from \`prisma.config.ts\`, which reads \`DATABASE_URL\`. The CLI does not read \`.env\`.

\`npm run db:push\` runs \`prisma db push\` as the superuser in \`DATABASE_SUPERUSER_URL\`, then applies \`prisma/rls.sql\`, the row-level security policy of each tenant-scoped table. The app role cannot create tables, and because it does not own them, their policies apply to it. Add a policy to \`prisma/rls.sql\` for every tenant-scoped model you add: a table without one is not filtered by tenant.
`;
    }
    return `
### 3b. Generate Prisma client

\`\`\`bash
npx prisma generate
npx prisma db push
\`\`\`
`;
  }
  if (preset.orm === "drizzle") {
    return `
### 3b. Create the tables

\`\`\`bash
npm run db:push
\`\`\`

The tables are defined in the \`app\` schema in \`src/schema.ts\`, which \`drizzle.config.ts\` points at. \`npm run db:push\` runs \`drizzle-kit push\` as the superuser in \`DATABASE_SUPERUSER_URL\`, then applies \`sql/rls.sql\`, the row-level security policy of each tenant-scoped table. Run \`drizzle-kit push\` only through this script, which the policies need. Add each tenant-scoped table that you add to \`sql/rls.sql\` too. drizzle-kit changes only the \`app\` schema.
`;
  }
  if (preset.database === "postgres") {
    return `
\`init.sql\` creates an example tenant-scoped table, \`notes\`, with its row-level security policy. Create every tenant-scoped table the same way, as the superuser in \`DATABASE_SUPERUSER_URL\`: a table without a policy is not filtered by tenant.${
  preset.orm === "knex"
    ? " Knex migrations (`npx knex migrate:latest`) read the default export of `knexfile.ts`, which connects as that superuser; the app uses `appConfig`, the app role in `DATABASE_URL`."
    : ""
}
`;
  }
  return "";
}

/** The step of the PostgreSQL rls presets that creates Stratum's tables and the first tenant. */
function getStratumTablesNote(preset: StackPreset): string {
  if (preset.database !== "postgres" || preset.strategy !== "rls") return "";
  const step = preset.orm === "prisma" || preset.orm === "drizzle" ? "3c" : "3b";
  return `
### ${step}. Create Stratum's tables and the first tenant

\`\`\`bash
npm run stratum:migrate
npm run tenant:create -- acme
\`\`\`

Stratum keeps your tenants in its own tables, and uses its own login for them, \`STRATUM_ADMIN_DATABASE_URL\`. \`tenant:create\` prints the ID of the tenant. Run \`stratum:migrate\` again after each upgrade of \`@stratum-hq/lib\`.
`;
}

/** The step of the PostgreSQL presets that checks the setup with stratum doctor. */
function getDoctorNote(preset: StackPreset): string {
  if (preset.database !== "postgres") return "";
  const prisma = preset.orm === "prisma";
  const isolated = preset.strategy !== "rls";
  let step = prisma || preset.orm === "drizzle" ? "3d" : "3c";
  if (isolated) step = prisma ? "3d" : "3c";
  return `
### ${step}. Check the setup

\`\`\`bash
npm run stratum:doctor
\`\`\`
${isolated ? "\nThe tenant tables have no tenant column and no row-level security, so the doctor does not check them: it checks Stratum's tables, `provisioned_tenants` and the roles.\n" : ""}`;
}

/** Setup steps of the PostgreSQL schema and database presets. */
function getProvisioningNote(preset: StackPreset): string {
  const schema = preset.strategy === "schema";
  const prisma = preset.orm === "prisma";
  const place = schema ? "schema, `tenant_{slug}`" : "database, `stratum_tenant_{slug}`";
  const where = schema ? "schema" : "database";
  const tables = prisma ? "pushes `prisma/schema.prisma` into it" : "runs `sql/tenant.sql` in it";
  const changes = prisma
    ? `After you change \`prisma/schema.prisma\`, push it to each tenant's ${where} as the superuser, with \`DATABASE_URL\` set to ${
        schema
          ? "`DATABASE_SUPERUSER_URL` plus `?schema=tenant_{slug}`"
          : "`DATABASE_SUPERUSER_URL` with the database name `stratum_tenant_{slug}`"
      }: \`npx prisma db push\`. \`prisma.config.ts\` reads the URL from \`DATABASE_URL\`, and the Prisma CLI does not read \`.env\`.`
    : `After you change \`sql/tenant.sql\`, apply the change to each tenant's ${where} as the superuser.`;
  const helper = prisma
    ? "`getTenantPrisma(tenantId)` in `src/stratum-prisma.ts` returns the Prisma client of the tenant's own " + where
    : "`tenantQuery(tenantId, sql, params)` and `withTenantTransaction(tenantId, fn)` in `src/stratum-db.ts` run queries in the tenant's own " + where;

  return `${prisma ? "\n### 3b. Generate the Prisma client\n\n```bash\nnpx prisma generate\n```\n\n`npx prisma generate` writes the Prisma 7 client to `src/generated/prisma`, which `src/stratum-prisma.ts` imports. Run it again after each change to `prisma/schema.prisma`. The Prisma CLI reads the connection URL from `prisma.config.ts`.\n" : ""}
### ${prisma ? "3c" : "3b"}. Provision each tenant

Each tenant's tables are in its own ${place}. Tenants share no table, so the tables need no tenant column and use no row-level security.

1. Create Stratum's tables and the first tenant. Stratum uses its own login for them, \`STRATUM_ADMIN_DATABASE_URL\`. \`tenant:create\` prints the ID of the tenant.

   \`\`\`bash
   npm run stratum:migrate
   npm run tenant:create -- acme
   \`\`\`
2. Provision the tenant:

   \`\`\`bash
   npm run tenant:provision -- <tenant-id> [slug]
   \`\`\`

   The script runs as the superuser in \`DATABASE_SUPERUSER_URL\`, never as the app role. It creates the tenant's ${where}, ${tables}, gives the app role read and write access to the tables, and records the tenant in \`provisioned_tenants\`. That table has row-level security: the app role sees only the row of the tenant that the helper looks up. The slug names the ${where} and defaults to the tenant's Stratum slug. If the script fails, it removes what it created, so you can run it again.

${changes}

In the app, ${helper}. Pass only the tenant ID from the verified token: the helper looks up the slug recorded for the tenant in \`provisioned_tenants\`, which the app role can only read, in a transaction that sets the tenant ID, and refuses a tenant that is not provisioned. Never take the slug from the hostname or a request header, which any caller can choose.

The ${where} name is fixed when the tenant is provisioned: it does not follow a later change of the tenant's Stratum slug. The script refuses a slug that names a provisioned ${where}, also when another tenant now has that slug in Stratum: pass another slug for the new tenant.
`;
}

/** The README warning that a provisioned name keeps the slug of provisioning time. */
function slugReuseNote(where: "database" | "tables"): string {
  const names = where === "tables" ? "The table names are fixed" : `The ${where} name is fixed`;
  const keeps = where === "tables" ? "they keep the slug the tenant had then and do not" : "it keeps the slug the tenant had then and does not";
  return `${names} when the tenant is provisioned: ${keeps} follow a later slug change. Do not change a provisioned tenant's slug. Never give a tenant a slug that another tenant had, even after a rename or a deletion: the new tenant would reach the old tenant's ${where}.`;
}

/** Setup steps of the MySQL presets. */
function getMysqlProvisioningNote(preset: StackPreset): string {
  const database = preset.strategy === "database";
  const where = database ? "database" : "tables";
  const place = database
    ? "Each tenant's tables are in its own database, `stratum_tenant_{slug}`."
    : "Each tenant has its own copy of each table, `{table}_{slug}`, in the app's database.";
  const helper = database
    ? "`tenantQuery(tenantId, sql, params)` in `src/stratum-db.ts` runs a query in the tenant's own database"
    : "`tenantQuery(tenantId, (table) => sql, params)` in `src/stratum-db.ts` runs a query on the tenant's own tables: name each table with `table(\"notes\")`, never by its plain name";
  const tables = database
    ? "Add your tenant tables to `sql/tenant.sql`."
    : "Add your tenant tables to `sql/tenant.sql`, named `{table}_{slug}`, and add each `{table}` to `BASE_TABLES` in `src/stratum-db.ts`.";

  return `
### 3b. Provision each tenant

${place} Tenants share no table, so the tables need no tenant column. ${tables}

\`\`\`bash
npm run tenant:provision -- <tenant-id> <slug>
\`\`\`

\`<tenant-id>\` is the \`tenant_id\` claim of the tenant's tokens, and \`<slug>\` names the tenant's ${where}: a lowercase letter, then lowercase letters, digits or underscores. The script runs as the admin user in \`DATABASE_SUPERUSER_URL\`, never as the app user. It creates the tenant's ${where} from \`sql/tenant.sql\`, gives the app user read and write access to ${database ? "it" : "them"}, and records the slug in \`_stratum_tenants\`. If it fails, it removes what it created, so you can run it again. Only one run works at a time: a second one waits up to 60 seconds for the first. After you change \`sql/tenant.sql\`, apply the change to each tenant's ${where} as the admin user${database ? "" : ", and grant the app user read and write access to each table you add"}.

The app user in \`DATABASE_URL\` creates, alters and drops nothing, and only reads \`_stratum_tenants\`: \`init.sql\` removes the rights the MySQL image gives it on the app's database.

In the app, ${helper}. Pass only the tenant ID from the verified token: the helper refuses an ID that is not 1 to 36 printable ASCII characters without spaces (\`src/stratum-tenant-id.ts\`), then looks up the tenant's slug in \`_stratum_tenants\`. Never take the slug from the hostname or a request header, which any caller can choose.

${slugReuseNote(where)}
`;
}

/**
 * The README section of the MySQL shared-table presets. It repeats the limits
 * of the @stratum-hq/mysql helper, because MySQL has no row-level security
 * and a query the helper refuses or does not see is the app's to scope.
 */
function getMysqlSharedNote(preset: StackPreset): string {
  return `
### 3b. Tenant tables

All tenants share each table, and the \`tenant_id\` column of a row names its tenant. \`init.sql\` creates an example tenant table, \`notes\`. Create each tenant table the same way, as the admin user in \`DATABASE_SUPERUSER_URL\`:

- Give it a \`tenant_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL\` column. \`ascii_bin\` compares letter case exactly.
- Give it an index that starts with \`tenant_id\`, or every scoped query reads the whole table.

The app user in \`DATABASE_URL\` reads and writes rows in the app's database. It creates, alters, drops and truncates nothing: \`init.sql\` removes the other rights the MySQL image gives it.${
    preset.orm === "knex"
      ? " Knex migrations (`npx knex migrate:latest`) read the default export of `knexfile.ts`, which connects as the admin user; the app uses `appConfig`, the app user."
      : ""
  }

### The tenant helper

MySQL has no row-level security. A query is filtered by tenant only when it goes through the generated helper. Pass the helper only the tenant ID from the verified token, never a value from the hostname or a request header, which any caller can choose. The helper refuses a tenant ID that is not 1 to 36 printable ASCII characters without spaces (\`src/stratum-tenant-id.ts\`).

${MYSQL_SHARED_HELPER_NOTES[preset.orm]}
`;
}

/** What the tenant helper of each MySQL shared-table preset does and does not scope, from the @stratum-hq/mysql README. */
const MYSQL_SHARED_HELPER_NOTES: Record<string, string> = {
  knex: `\`tenantKnex(tenantId)\` in \`src/stratum-knex.ts\` returns a Knex table builder for the tenant, from \`withTenantScope\` of \`@stratum-hq/mysql\`:

\`\`\`ts
const notes = await tenantKnex(tenantId)("notes").where("body", "like", q);
\`\`\`

- Each query reads, changes or deletes only the tenant's rows. Your where clauses are grouped after the tenant condition, so an \`orWhere()\` cannot widen it.
- \`insert()\` sets \`tenant_id\`, and \`update()\` never changes it.
- Joins (\`join()\`, \`leftJoin()\`, \`joinRaw()\` and the other forms), \`union()\` and \`unionAll()\` throw, because the tenant condition covers only the builder's own table. To combine tables, use a tenant builder as a \`whereIn()\` subquery.
- \`onConflict().merge()\`, \`upsert()\`, \`truncate()\` and \`modify()\` throw.
- \`insert()\` and \`update()\` accept only column names made of ASCII letters, digits, \`_\` and \`$\`.
- Not scoped: \`knex\` itself, \`knex.raw()\`, and a table without a \`tenant_id\` column. Write the \`tenant_id\` condition of such a query yourself.`,
  sequelize: `\`withTenantScope(tenantId, fn)\` in \`src/stratum-sequelize.ts\` runs \`fn\` in a transaction, through \`withMysqlTenantScope\` of \`@stratum-hq/mysql\`. Pass the transaction to every query in \`fn\`:

\`\`\`ts
const notes = await withTenantScope(tenantId, (transaction) => Note.findAll({ transaction }));
\`\`\`

In \`fn\`, for every model with a \`tenant_id\` column:

- \`findAll()\`, \`findOne()\`, \`count()\` and the other reads return only the tenant's rows, and includes of tenant models are filtered too.
- \`update()\`, \`destroy()\`, \`increment()\` and \`decrement()\` change only the tenant's rows, and never write \`tenant_id\`.
- \`create()\`, \`bulkCreate()\` and \`save()\` of a new instance set \`tenant_id\`.
- \`upsert()\`, \`bulkCreate()\` with \`updateOnDuplicate\`, and \`truncate()\` are refused, because MySQL applies \`ON DUPLICATE KEY UPDATE\` on any unique key. Look the row up with \`findOne()\`, then \`update()\` or \`create()\` it.

Not scoped: raw \`sequelize.query()\`, \`queryInterface\` calls by table name, models without a \`tenant_id\` column, the junction model of a many-to-many include, and any query outside \`fn\`.`,
  pg: `\`tenantDb(tenantId)\` in \`src/stratum-db.ts\` returns the scoped queries of \`MysqlSharedAdapter\` from \`@stratum-hq/mysql\` for the tenant:

\`\`\`ts
const notes = await tenantDb(tenantId).select("notes", { id: 1 });
await tenantDb(tenantId).insert("notes", { body: "hello" });
\`\`\`

- \`select()\`, \`update()\` and \`delete()\` read or change only the tenant's rows. \`delete()\` without conditions deletes all of the tenant's rows in the table.
- \`insert()\` sets \`tenant_id\`, and \`update()\` never changes it.
- Conditions are column equality only, joined with AND: \`{ id: 1, body: "x" }\` is \`id = 1 AND body = 'x'\`. There are no joins, ranges or ordering.
- Not scoped: the exported \`pool\` itself. For any other query, use \`pool\` and write the \`tenant_id = ?\` condition yourself.`,
};

const MYSQL_SHARED_HELPER_NAME: Record<string, string> = {
  pg: "`MysqlSharedAdapter`",
  knex: "`withTenantScope`",
  sequelize: "`withMysqlTenantScope`",
};

/** Setup steps of the MongoDB presets. */
function getMongoProvisioningNote(preset: StackPreset): string {
  const collection = preset.strategy === "collection";
  const where = collection ? "collections" : "database";
  const helper = collection
    ? "`getTenantModel(baseCollection, schema, tenantId)` in `src/stratum-mongoose.ts` returns the tenant's model for a collection"
    : "`getTenantConnection(tenantId)` in `src/stratum-mongoose.ts` returns a connection to the tenant's own database";
  return `
### 3b. Create the app user and provision each tenant

\`\`\`bash
npm run db:init
npm run tenant:provision -- <tenant-id> <slug>
\`\`\`

Both scripts run as the root user of \`docker-compose.yml\` in \`MONGODB_ADMIN_URI\`. \`npm run db:init\` creates the app user in \`MONGODB_URI\`, which the app connects as. You can run it again, for example after it failed: it keeps an app user that exists, with its password. The app user reads and writes ${collection ? "the tenants' collections" : "the tenant databases that provisioning grants it"}, only reads the routing records, and cannot drop or rename anything or manage users.

\`npm run tenant:provision\` runs once per tenant. \`<tenant-id>\` is the \`tenant_id\` claim of the tenant's tokens, and \`<slug>\` names the tenant's ${where}: a lowercase letter, then lowercase letters, digits or underscores. It records the slug in the \`tenants\` collection of the \`{database}_routing\` database${collection ? "" : " and gives the app user read and write access to the tenant's database"}. It refuses a tenant ID or slug that is already provisioned, and a slug whose ${where} already exist${collection ? "" : "s"}.

In the app, ${helper}. Pass only the tenant ID from the verified token: the helper looks up the tenant's slug in the routing records and refuses a tenant that is not provisioned. Never take the slug from the hostname or a request header such as \`x-tenant-slug\`, which any caller can choose.
`;
}

function getStrategyDescription(preset: StackPreset): string {
  switch (preset.strategy) {
    case "rls":
      return `- **Row-Level Security**: every tenant-scoped table has a \`tenant_id\` column and a row-level security policy that compares it with \`app.current_tenant_id\`
- The generated tenant helper sets \`app.current_tenant_id\` in each tenant transaction; a table without a policy is not filtered
- All tenants share one database and schema`;
    case "schema":
      return `- **Schema-per-tenant**: each tenant's tables are in its own PostgreSQL schema, \`tenant_{slug}\`, which \`npm run tenant:provision\` creates
- The generated helper (${preset.orm === "prisma" ? "`SchemaPrismaAdapter`" : "`SchemaRawAdapter`"} from \`@stratum-hq/db-adapters\`) sends each query to the schema of the tenant in the verified token
- Shared database, isolated schemas, no row-level security`;
    case "database":
      if (preset.database === "mongodb") {
        return `- **Database-per-tenant**: each tenant's data is in its own MongoDB database, \`stratum_tenant_{slug}\`, the name \`MongoDatabaseAdapter\` from \`@stratum-hq/mongodb\` uses
- The generated helper picks the database by the slug recorded for the tenant ID in the verified token
- The app connects to every tenant database as the same app user, so the helper's choice of database is what keeps tenants apart`;
      }
      if (preset.database === "mysql") {
        return `- **Database-per-tenant**: each tenant's tables are in its own MySQL database, \`stratum_tenant_{slug}\`, which \`npm run tenant:provision\` creates
- The generated helper (\`MysqlDatabaseAdapter\` from \`@stratum-hq/mysql\`) sends each query to the database of the tenant in the verified token
- The app connects to every tenant database as the same app user, so the helper's choice of database is what keeps tenants apart`;
      }
      return `- **Database-per-tenant**: each tenant's tables are in its own PostgreSQL database, \`stratum_tenant_{slug}\`, which \`npm run tenant:provision\` creates
- The generated helper (${preset.orm === "prisma" ? "`DatabasePrismaAdapter`" : "`DatabaseRawAdapter`"} from \`@stratum-hq/db-adapters\`) sends each query to the database of the tenant in the verified token
- The app connects to every tenant database as the same app role, so the helper's choice of database is what keeps tenants apart; no row-level security`;
    case "collection":
      return `- **Collection-per-tenant**: each tenant has its own copy of each collection, \`{collection}_{slug}\`, the name \`MongoCollectionAdapter\` from \`@stratum-hq/mongodb\` uses
- The generated helper names the collections by the slug recorded for the tenant ID in the verified token
- Shared database, one set of collections per tenant`;
    case "table-prefix":
      return `- **Table-per-tenant**: each tenant has its own copy of each table, \`{table}_{slug}\`, which \`npm run tenant:provision\` creates
- The generated helper (\`MysqlTableAdapter\` from \`@stratum-hq/mysql\`) names the tables of the tenant in the verified token
- Shared database, one set of tables per tenant`;
    case "shared":
      return `- **Shared table**: all tenants share each table, and the \`tenant_id\` column of a row names its tenant
- The generated helper (${MYSQL_SHARED_HELPER_NAME[preset.orm]} from \`@stratum-hq/mysql\`) adds the tenant of the verified token to each query it runs
- MySQL has no row-level security, so a query that does not go through the helper is not filtered by tenant`;
    default:
      return "";
  }
}
