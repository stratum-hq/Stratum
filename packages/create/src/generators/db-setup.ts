import type { StackPreset } from "../matrix.js";
import { PRISMA_APP_SCHEMA, PROVISIONED_TENANTS, tenantIsolationPolicySql } from "./init-sql.js";

export interface DbSetupFile {
  filename: string;
  content: string;
}

export function generateDbSetup(preset: StackPreset): DbSetupFile[] {
  const files = ormSetup(preset);
  if (preset.database === "postgres") {
    files.push({ filename: "scripts/stratum-migrate.mjs", content: STRATUM_MIGRATE });
    files.push({ filename: "scripts/create-tenant.mjs", content: CREATE_TENANT });
    // The Prisma and Drizzle rls presets keep their tables outside public.
    const appSchema = preset.strategy === "rls" && (preset.orm === "prisma" || preset.orm === "drizzle");
    files.push({ filename: "scripts/stratum-doctor.mjs", content: stratumDoctorScript(appSchema) });
  }
  if (preset.framework !== "nextjs") return files;
  // The bundler of Next.js does not resolve a `.js` specifier to a `.ts` file.
  // Node needs the `.js` in the other frameworks, so they keep it.
  return files.map((file) => ({
    ...file,
    content: file.content.replace(/(from "\.{1,2}\/[^"]+)\.js"/g, '$1"'),
  }));
}

/**
 * Report whether the generated code imports @stratum-hq/lib. The library
 * refuses to load in production without its key material, so such a project
 * needs it.
 */
export function importsStratumLib(preset: StackPreset): boolean {
  return generateDbSetup(preset).some((file) => file.content.includes('from "@stratum-hq/lib"'));
}

function ormSetup(preset: StackPreset): DbSetupFile[] {
  switch (preset.orm) {
    case "prisma":
      return generatePrismaSetup(preset);
    case "drizzle":
      return generateDrizzleSetup(preset);
    case "sequelize":
      return generateSequelizeSetup(preset);
    case "knex":
      return generateKnexSetup(preset);
    case "mongoose":
      return generateMongooseSetup(preset);
    case "pg":
      return generatePgSetup(preset);
  }
}

function generatePrismaSetup(preset: StackPreset): DbSetupFile[] {
  const provider = preset.database === "mysql" ? "mysql" : "postgresql";
  const isolated = isIsolatedPostgres(preset);
  // On the rls preset, Stratum's own tables share the database with the
  // models, so the models get their own schema (see prismaSharedModels).
  const ownSchema = preset.database === "postgres" && preset.strategy === "rls";

  const files: DbSetupFile[] = [
    {
      filename: "prisma/schema.prisma",
      content: `// Prisma schema for Stratum multi-tenancy
// prisma generate writes the client to src/generated/prisma. The app imports
// it from there, not from @prisma/client.
generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

// The connection URL is in prisma.config.ts.
datasource db {
  provider = "${provider}"${ownSchema ? `
  schemas  = ["${PRISMA_APP_SCHEMA}"]` : ""}
}

${isolated ? prismaIsolatedModels(preset.strategy) : prismaSharedModels(ownSchema)}`,
    },
    { filename: "prisma.config.ts", content: PRISMA_CONFIG },
  ];

  if (preset.database !== "postgres" || preset.strategy === "rls") {
    files.push({
      filename: "src/stratum-prisma.ts",
      content: `// Prisma client with Stratum tenant-scoped queries
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { prismaWithTenant } from "@stratum-hq/db-adapters";
import { PrismaClient } from "./generated/prisma/client.js";

// Prisma 7 connects through a driver adapter. The models name their schema
// with @@schema, so the driver adapter needs no schema option.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Create a tenant-scoped Prisma client. Each query runs in a transaction that
// sets app.current_tenant_id, the setting that the row-level security
// policies in prisma/rls.sql read. A table without such a policy is not
// filtered.
export function createTenantPrisma(getTenantId: () => string) {
  return prismaWithTenant(prisma, getTenantId, pool);
}

// Usage:
// const tenantPrisma = createTenantPrisma(() => currentTenantId);
// const notes = await tenantPrisma.note.findMany();

export { prisma, pool };
`,
    });
  }

  if (preset.database === "postgres" && preset.strategy === "rls") {
    files.push({ filename: "prisma/rls.sql", content: PRISMA_RLS_SQL });
    files.push({ filename: "scripts/db-push.mjs", content: PRISMA_DB_PUSH });
  }

  if (isolated) {
    files.push({ filename: "src/stratum-tenant.ts", content: TENANT_SLUG_LOOKUP });
    files.push({ filename: "src/stratum-prisma.ts", content: prismaIsolatedClient(preset.strategy) });
    files.push({ filename: "scripts/provision-tenant.mjs", content: provisionTenantScript(preset) });
  }

  return files;
}

function prismaSharedModels(ownSchema: boolean): string {
  return `// An example tenant-scoped model: every row carries the tenant it belongs to.
// Stratum's own tables, such as tenants, are created by Stratum, not here.
// Each tenant-scoped model needs a tenantId column and a row-level security
// policy in prisma/rls.sql.${ownSchema ? `
//
// Every model is in the ${PRISMA_APP_SCHEMA} schema (@@schema("${PRISMA_APP_SCHEMA}")). Stratum's tables are in
// public, and prisma db push changes only the schemas listed in the
// datasource, so it never drops or alters them. Give each model you add
// @@schema("${PRISMA_APP_SCHEMA}") too.` : ""}
model Note {
  id        String   @id @default(uuid()) @db.Uuid
  tenantId  String   @map("tenant_id") @db.Uuid
  body      String
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  @@index([tenantId])
  @@map("notes")${ownSchema ? `
  @@schema("${PRISMA_APP_SCHEMA}")` : ""}
}
`;
}

function prismaIsolatedModels(strategy: string): string {
  const where = strategy === "schema" ? "schema" : "database";
  return `// Your tenant-scoped models. Every tenant has its own ${where}, which
// \`npm run tenant:provision\` creates and pushes these models into, so the
// tables need no tenant column. Stratum's own tables, such as tenants, are
// created by Stratum, not here.
model Note {
  id        String   @id @default(uuid())
  body      String
  createdAt DateTime @default(now()) @map("created_at")

  @@map("notes")
}
`;
}

/**
 * True for the PostgreSQL presets that isolate tenants by schema or by
 * database. Their generated code routes each tenant to its own schema or
 * database and uses no row-level security.
 */
function isIsolatedPostgres(preset: StackPreset): boolean {
  return preset.database === "postgres" && (preset.strategy === "schema" || preset.strategy === "database");
}

/**
 * prisma.config.ts: Prisma 7 reads the connection URL from this file, not
 * from prisma/schema.prisma.
 */
const PRISMA_CONFIG = `// Settings of the Prisma CLI. Prisma 7 reads the connection URL here, not
// from prisma/schema.prisma.
//
// The Prisma CLI does not read .env. The npm scripts set DATABASE_URL to the
// superuser in DATABASE_SUPERUSER_URL before they run prisma db push. If you
// run prisma db push yourself, set DATABASE_URL to that superuser first.
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    // prisma generate needs no database, so DATABASE_URL can be unset for it.
    url: process.env.DATABASE_URL,
  },
});
`;

const PRISMA_RLS_SQL = `-- Row-level security for the tenant-scoped tables of prisma/schema.prisma.
-- npm run db:push applies this file as the superuser after prisma db push.
-- Add the same statements for every tenant-scoped table you add: a table
-- without a policy is not filtered by tenant. The tables are in the
-- ${PRISMA_APP_SCHEMA} schema.
--
-- FORCE makes the policy apply to the table owner too. The app role does not
-- own the tables (the superuser creates them), and it is not a superuser and
-- has no BYPASSRLS, so the policy applies to it.
${tenantIsolationPolicySql(`${PRISMA_APP_SCHEMA}.notes`)}`;

const STRATUM_MIGRATE = `// Creates Stratum's tables, or updates them after an upgrade of
// @stratum-hq/lib. Run it with: npm run stratum:migrate
//
// It connects with Stratum's own login, STRATUM_ADMIN_DATABASE_URL (see
// init.sql), which then owns the tables. Never run it as the superuser: the
// app role would get write access to them.
import pg from "pg";
import { migrate } from "@stratum-hq/lib";

const url = process.env.STRATUM_ADMIN_DATABASE_URL;
if (!url) throw new Error("STRATUM_ADMIN_DATABASE_URL must be set (see .env.example)");

const pool = new pg.Pool({ connectionString: url });
try {
  await migrate({ pool, applyControlRole: true });
} finally {
  await pool.end();
}
console.log("Stratum's tables are up to date");
`;

const CREATE_TENANT = `// Creates a tenant with Stratum. Run npm run stratum:migrate first, then:
//   npm run tenant:create -- <slug> [name]
import pg from "pg";
import { Stratum } from "@stratum-hq/lib";

const [slug, name = slug] = process.argv.slice(2);
if (!slug) {
  console.error("Usage: npm run tenant:create -- <slug> [name]");
  process.exit(1);
}
for (const key of ["DATABASE_URL", "STRATUM_ADMIN_DATABASE_URL"]) {
  if (!process.env[key]) throw new Error(\`\${key} must be set (see .env.example)\`);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const adminPool = new pg.Pool({ connectionString: process.env.STRATUM_ADMIN_DATABASE_URL });
try {
  const tenant = await new Stratum({ pool, adminPool }).createTenant({ name, slug });
  console.log(\`Created tenant \${slug} with ID \${tenant.id}\`);
} finally {
  await pool.end();
  await adminPool.end();
}
`;

/** scripts/stratum-doctor.mjs. With \`appSchema\`, the doctor also checks the tables in that schema. */
function stratumDoctorScript(appSchema: boolean): string {
  const searchPath = appSchema
    ? `
// stratum doctor checks the schemas on the search path of the app login. Your
// tables are in the ${PRISMA_APP_SCHEMA} schema, so the doctor, and only the doctor, gets it
// on its search path.
const databaseUrl = new URL(process.env.DATABASE_URL);
const options = databaseUrl.searchParams.get("options") ?? process.env.PGOPTIONS;
databaseUrl.searchParams.set("options", [options, "-c search_path=public,${PRISMA_APP_SCHEMA}"].filter(Boolean).join(" "));
`
    : "";
  return `// Runs stratum doctor with the two logins of .env: npm run stratum:doctor
//
// The CLI reads the admin login from DATABASE_ADMIN_URL.
import { spawnSync } from "node:child_process";

for (const key of ["DATABASE_URL", "STRATUM_ADMIN_DATABASE_URL"]) {
  if (!process.env[key]) throw new Error(\`\${key} must be set (see .env.example)\`);
}
${searchPath}
const result = spawnSync("npx", ["stratum", "doctor"], {
  stdio: "inherit",
  env: {
    ...process.env,${appSchema ? `
    DATABASE_URL: databaseUrl.toString(),` : ""}
    DATABASE_ADMIN_URL: process.env.STRATUM_ADMIN_DATABASE_URL,
  },
});
process.exitCode = result.status ?? 1;
`;
}

const DRIZZLE_RLS_SQL = `-- Row-level security for the tenant-scoped tables of src/schema.ts.
-- npm run db:push applies this file as the superuser after drizzle-kit push.
-- These statements define the policy and force it. Add them for every
-- tenant-scoped table you add. The tables are in the ${PRISMA_APP_SCHEMA} schema.
--
-- FORCE makes the policy apply to the table owner too. The app role does not
-- own the tables (the superuser creates them), and it is not a superuser and
-- has no BYPASSRLS, so the policy applies to it.
${tenantIsolationPolicySql(`${PRISMA_APP_SCHEMA}.notes`)}`;

const DRIZZLE_DB_PUSH = `// Creates the tables of src/schema.ts and applies their row-level security
// policies (sql/rls.sql). Run it with: npm run db:push
//
// Both steps run as the superuser in DATABASE_SUPERUSER_URL, which
// drizzle.config.ts reads. The app role (DATABASE_URL) cannot create tables,
// and must not own them. drizzle-kit changes only the ${PRISMA_APP_SCHEMA} schema, which
// drizzle.config.ts lists, so Stratum's tables in public are left alone.
// Arguments after -- go to drizzle-kit push.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import pg from "pg";

const superuserUrl = process.env.DATABASE_SUPERUSER_URL;
if (!superuserUrl) throw new Error("DATABASE_SUPERUSER_URL must be set (see .env.example)");

const push = spawnSync(
  process.execPath,
  ["--import", "./scripts/check-push.mjs", "node_modules/drizzle-kit/bin.cjs", "push", ...process.argv.slice(2)],
  { stdio: "inherit" },
);
if (push.status !== 0) {
  console.error("drizzle-kit push did not finish, so sql/rls.sql is not applied.");
  console.error("Run npm run db:push in a terminal, where drizzle-kit can ask its questions.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: superuserUrl });
await client.connect();
try {
  await client.query(readFileSync("sql/rls.sql", "utf8"));
} finally {
  await client.end();
}
console.log("Applied sql/rls.sql");
`;

const DRIZZLE_CHECK_PUSH = `// scripts/db-push.mjs loads this file into drizzle-kit push. drizzle-kit can
// exit with code 0 when it did not finish, for example when it has a question
// and there is no terminal. This file then makes the exit code 1.
let finished = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  if (/\\] (Changes applied|No changes detected)/.test(String(chunk))) finished = true;
  return write(chunk, ...rest);
};
process.on("exit", (code) => {
  if (code === 0 && !finished) process.exitCode = 1;
});
`;

const PRISMA_DB_PUSH = `// Creates the tables of prisma/schema.prisma and their row-level security
// policies (prisma/rls.sql). Run it with: npm run db:push
//
// Both steps run as the superuser in DATABASE_SUPERUSER_URL. The app role
// (DATABASE_URL) cannot create tables, and must not own them. prisma db push
// changes only the ${PRISMA_APP_SCHEMA} schema, which the datasource lists, so Stratum's
// tables in public are left alone.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import pg from "pg";

const superuserUrl = process.env.DATABASE_SUPERUSER_URL;
if (!superuserUrl) throw new Error("DATABASE_SUPERUSER_URL must be set (see .env.example)");

execFileSync("npx", ["prisma", "db", "push"], {
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: superuserUrl },
});

const client = new pg.Client({ connectionString: superuserUrl });
await client.connect();
try {
  await client.query(readFileSync("prisma/rls.sql", "utf8"));
} finally {
  await client.end();
}
console.log("Applied prisma/rls.sql");
`;

/**
 * src/stratum-tenant.ts of the schema and database presets: the schema and
 * database adapters take a tenant slug, and the verified token carries the
 * tenant ID, so the generated code looks up the slug that provisioning
 * recorded for the tenant.
 */
const TENANT_SLUG_LOOKUP = `// Maps a verified tenant ID to the slug that names the tenant's own schema
// (tenant_{slug}) or database (stratum_tenant_{slug}), as npm run
// tenant:provision recorded it in ${PROVISIONED_TENANTS}.
import { Pool } from "pg";
import { withTenantContext } from "@stratum-hq/db-adapters";
import { Stratum } from "@stratum-hq/lib";

// The app role in DATABASE_URL, which reads ${PROVISIONED_TENANTS} (see init.sql).
const appPool = new Pool({ connectionString: process.env.DATABASE_URL });

// Stratum reads its own tables through its own login,
// STRATUM_ADMIN_DATABASE_URL (see init.sql). The app role has no access to them.
export const stratum = new Stratum({
  pool: appPool,
  adminPool: new Pool({ connectionString: process.env.STRATUM_ADMIN_DATABASE_URL }),
});

/**
 * The slug that names the schema or database of the tenant with this ID: the
 * one recorded when the tenant was provisioned, which a later change of the
 * tenant's Stratum slug does not move. Pass only the tenant_id claim of a
 * verified token, as the generated server resolves it. Never take the slug
 * from the hostname or from a header such as x-tenant-slug: any caller can
 * choose those. Throws when Stratum has no tenant with this ID or the tenant
 * is not provisioned.
 */
export async function tenantSlug(tenantId: string): Promise<string> {
  await stratum.getTenant(tenantId);
  // The row-level security policy of ${PROVISIONED_TENANTS} shows only the row of
  // the tenant that this transaction sets.
  const { rows } = await withTenantContext(appPool, tenantId, (client) =>
    client.query<{ slug: string }>("SELECT slug FROM ${PROVISIONED_TENANTS} WHERE tenant_id = $1", [tenantId]),
  );
  if (rows.length === 0) throw new Error(\`No provisioned tenant has the ID \${tenantId}\`);
  return rows[0].slug;
}
`;

/** The DatabasePoolManager of the database presets. */
const DATABASE_POOL_MANAGER = `// The manager opens one pool per tenant database, with the settings of
// DATABASE_URL and the tenant's database name.
export const poolManager = new DatabasePoolManager({
  baseConnectionConfig: { connectionString: process.env.DATABASE_URL },
});`;

function prismaIsolatedClient(strategy: string): string {
  if (strategy === "schema") {
    return `// Prisma with Stratum schema-per-tenant isolation: each tenant's tables are in
// its own schema, tenant_{slug}, and each tenant gets a Prisma client bound to
// that schema.
import { PrismaPg } from "@prisma/adapter-pg";
import { SchemaPrismaAdapter } from "@stratum-hq/db-adapters";
import { PrismaClient } from "./generated/prisma/client.js";
import { tenantSlug } from "./stratum-tenant.js";

// Connects as the app role in DATABASE_URL. Prisma schema-qualifies every
// table, so the adapter gives each tenant's PrismaPg driver adapter the
// tenant's schema. Prisma 7 ignores a schema parameter in the URL, so
// without the driver adapter every tenant would use the same schema.
export const adapter = new SchemaPrismaAdapter(PrismaClient, process.env.DATABASE_URL!, { driverAdapter: PrismaPg });

/** The Prisma client of the tenant's schema. Pass the tenant ID of a verified token. */
export async function getTenantPrisma(tenantId: string): Promise<PrismaClient> {
  return adapter.getClient(await tenantSlug(tenantId));
}

// Usage:
// const prisma = await getTenantPrisma(tenantId);
// const notes = await prisma.note.findMany();
`;
  }
  return `// Prisma with Stratum database-per-tenant isolation: each tenant's tables are
// in its own database, stratum_tenant_{slug}, and each tenant gets a Prisma
// client bound to that database.
import { PrismaPg } from "@prisma/adapter-pg";
import { DatabasePoolManager, DatabasePrismaAdapter } from "@stratum-hq/db-adapters";
import { PrismaClient } from "./generated/prisma/client.js";
import { tenantSlug } from "./stratum-tenant.js";

${DATABASE_POOL_MANAGER}

// Connects as the app role in DATABASE_URL, with the tenant's database name.
// Prisma 7 connects through a driver adapter, so the adapter gives each
// tenant client a PrismaPg driver adapter with the tenant's database URL.
export const adapter = new DatabasePrismaAdapter(poolManager, PrismaClient, process.env.DATABASE_URL!, { driverAdapter: PrismaPg });

/** The Prisma client of the tenant's database. Pass the tenant ID of a verified token. */
export async function getTenantPrisma(tenantId: string): Promise<PrismaClient> {
  return adapter.getClient(await tenantSlug(tenantId));
}

// Usage:
// const prisma = await getTenantPrisma(tenantId);
// const notes = await prisma.note.findMany();
`;
}

function pgIsolatedClient(strategy: string): string {
  if (strategy === "schema") {
    return `// PostgreSQL client with Stratum schema-per-tenant isolation: each tenant's
// tables are in its own schema, tenant_{slug}.
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { SchemaRawAdapter } from "@stratum-hq/db-adapters";
import { tenantSlug } from "./stratum-tenant.js";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Runs each query in a transaction whose search_path is only the tenant's
// schema, so an unqualified table name resolves to the tenant's table.
const adapter = new SchemaRawAdapter(pool);

/** Runs one query in the tenant's schema. Pass the tenant ID of a verified token. */
export async function tenantQuery<T extends QueryResultRow = QueryResultRow>(
  tenantId: string,
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  return adapter.query<T>(await tenantSlug(tenantId), text, values);
}

/** Runs fn in one transaction in the tenant's schema. */
export async function withTenantTransaction<T>(
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return adapter.executeWithTenantContext(await tenantSlug(tenantId), fn);
}

// Usage:
// const { rows } = await tenantQuery(tenantId, "SELECT * FROM notes");

export { pool };
`;
  }
  return `// PostgreSQL client with Stratum database-per-tenant isolation: each tenant's
// tables are in its own database, stratum_tenant_{slug}.
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { DatabasePoolManager, DatabaseRawAdapter } from "@stratum-hq/db-adapters";
import { tenantSlug } from "./stratum-tenant.js";

${DATABASE_POOL_MANAGER}

const adapter = new DatabaseRawAdapter(poolManager);

/** Runs one query in the tenant's database. Pass the tenant ID of a verified token. */
export async function tenantQuery<T extends QueryResultRow = QueryResultRow>(
  tenantId: string,
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  return adapter.query<T>(await tenantSlug(tenantId), text, values);
}

/** Runs fn in one transaction in the tenant's database. */
export async function withTenantTransaction<T>(
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return adapter.executeWithTenantContext(await tenantSlug(tenantId), fn);
}

// Usage:
// const { rows } = await tenantQuery(tenantId, "SELECT * FROM notes");
`;
}

const PG_TENANT_SQL = `-- The tables of one tenant. npm run tenant:provision runs this file as the
-- superuser in each new tenant's own schema or database, so the tables need
-- no tenant column. Add your tenant-scoped tables here.
CREATE TABLE notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

/**
 * scripts/provision-tenant.mjs: creates one tenant's schema or database and
 * its tables, as the superuser, gives the app role read and write access, and
 * records the tenant in provisioned_tenants. A run that fails removes what it
 * created, so it can run again.
 */
function provisionTenantScript(preset: StackPreset): string {
  const schema = preset.strategy === "schema";
  const prisma = preset.orm === "prisma";
  const what = schema ? "schema (tenant_{slug})" : "database (stratum_tenant_{slug})";
  const where = schema ? "schema" : "database";
  const tables = prisma ? "pushes prisma/schema.prisma into it" : "runs sql/tenant.sql in it";
  const adapterImport = schema
    ? `import { createSchema, tenantSchemaName } from "@stratum-hq/db-adapters";`
    : `import { createDatabase, dropDatabase, getDatabaseName } from "@stratum-hq/db-adapters";`;

  const grants = (target: string, indent: string) => `${indent}await client.query(\`GRANT USAGE ON SCHEMA ${target} TO \${appRole}\`);
${indent}await client.query(\`ALTER DEFAULT PRIVILEGES IN SCHEMA ${target} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO \${appRole}\`);
${indent}await client.query(\`ALTER DEFAULT PRIVILEGES IN SCHEMA ${target} GRANT USAGE, SELECT ON SEQUENCES TO \${appRole}\`);`;

  const pushPrisma = (urlVar: string, indent: string) => `${indent}// Push prisma/schema.prisma as the superuser, which then owns the tables.
${indent}// prisma.config.ts reads the URL from DATABASE_URL.
${indent}execFileSync("npx", ["prisma", "db", "push"], {
${indent}  stdio: "inherit",
${indent}  env: { ...process.env, DATABASE_URL: ${urlVar} },
${indent}});`;

  const record = `INSERT INTO public.${PROVISIONED_TENANTS} (tenant_id, slug) VALUES ($1, $2)`;

  const body = schema
    ? `const schema = tenantSchemaName(slug);
const client = new pg.Client({ connectionString: superuserUrl });
await client.connect();
try {
  await client.query("BEGIN");
  // Fails if the schema exists: it may hold another tenant's data.
  await createSchema(client, slug);
${grants("${schema}", "  ")}${
        prisma
          ? `
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  await client.end();
  throw err;
}

// prisma db push creates the tables in the schema that this URL parameter
// names. The Prisma 7 client ignores the parameter, but the Prisma CLI does not.
const schemaUrl = new URL(superuserUrl);
schemaUrl.searchParams.set("schema", schema);
try {
${pushPrisma("schemaUrl.toString()", "  ")}
  await client.query(${JSON.stringify(record)}, [tenantId, slug]);
} catch (err) {
  // Remove the schema this run created, so it can run again.
  await client.query(\`DROP SCHEMA \${schema} CASCADE\`);
  throw err;
} finally {
  await client.end();
}
`
          : `
  await client.query(\`SET LOCAL search_path TO \${schema}\`);
  await client.query(readFileSync("sql/tenant.sql", "utf8"));
  await client.query(${JSON.stringify(record)}, [tenantId, slug]);
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  throw err;
} finally {
  await client.end();
}
`
      }console.log(\`Provisioned schema \${schema} for tenant \${tenantId}\`);
`
    : `const database = getDatabaseName(slug);
const databaseUrl = new URL(superuserUrl);
databaseUrl.pathname = \`/\${database}\`;
const admin = new pg.Client({ connectionString: superuserUrl });
await admin.connect();
let created = false;
try {
  // Fails if the database exists: it may hold another tenant's data.
  await createDatabase(admin, slug);
  created = true;
  const client = new pg.Client({ connectionString: databaseUrl.toString() });
  await client.connect();
  try {
    // Only the roles granted these by name create objects in public or
    // temporary tables in the tenant's database.
    await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
    await client.query(\`REVOKE TEMPORARY ON DATABASE "\${database}" FROM PUBLIC\`);
${grants("public", "    ")}${
        prisma
          ? ""
          : `
    await client.query(readFileSync("sql/tenant.sql", "utf8"));`
      }
  } finally {
    await client.end();
  }
${prisma ? `${pushPrisma("databaseUrl.toString()", "  ")}
` : ""}  await admin.query(${JSON.stringify(record)}, [tenantId, slug]);
} catch (err) {
  // Remove the database this run created, so it can run again.
  if (created) await dropDatabase(admin, slug);
  throw err;
} finally {
  await admin.end();
}
console.log(\`Provisioned database \${database} for tenant \${tenantId}\`);
`;

  return `// Provisions one tenant: creates its own ${what}
// and ${tables}, then records the tenant in ${PROVISIONED_TENANTS},
// where the app looks up the ${where} of a verified tenant ID.
//
// Create the tenant with Stratum first, then run:
//   npm run tenant:provision -- <tenant-id> [slug]
//
// The slug names the ${where}. It defaults to the tenant's Stratum slug. A
// slug that names a provisioned ${where} is refused, even after the tenant
// that had it was renamed, so pass another slug for that tenant.
//
// It runs as the superuser in DATABASE_SUPERUSER_URL, which creates and owns
// the tenant's tables, and gives the app role in DATABASE_URL read and write
// access to them. It reads the tenant through Stratum's own login,
// STRATUM_ADMIN_DATABASE_URL. If it fails, it removes what it created, so you
// can run it again.
${prisma ? `import { execFileSync } from "node:child_process";
` : `import { readFileSync } from "node:fs";
`}import pg from "pg";
import { Stratum } from "@stratum-hq/lib";
${adapterImport}

const tenantId = process.argv[2];
if (!tenantId) {
  console.error("Usage: npm run tenant:provision -- <tenant-id> [slug]");
  process.exit(1);
}
for (const key of ["DATABASE_URL", "DATABASE_SUPERUSER_URL", "STRATUM_ADMIN_DATABASE_URL"]) {
  if (!process.env[key]) throw new Error(\`\${key} must be set (see .env.example)\`);
}
const superuserUrl = process.env.DATABASE_SUPERUSER_URL;
const appRoleName = decodeURIComponent(new URL(process.env.DATABASE_URL).username);
if (!/^[a-z_][a-z0-9_]*$/.test(appRoleName)) throw new Error(\`Unexpected app role name: \${appRoleName}\`);
const appRole = \`"\${appRoleName}"\`;

const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const stratumPool = new pg.Pool({ connectionString: process.env.STRATUM_ADMIN_DATABASE_URL });
let slug;
try {
  // Throws when Stratum has no tenant with this ID.
  const tenant = await new Stratum({ pool: appPool, adminPool: stratumPool }).getTenant(tenantId);
  slug = process.argv[3] ?? tenant.slug;
} finally {
  await appPool.end();
  await stratumPool.end();
}
// The Stratum slug rule.
if (!/^[a-z][a-z0-9_]{0,62}$/.test(slug)) throw new Error(\`Invalid tenant slug: \${slug}\`);

// Each tenant and each slug is provisioned once.
const check = new pg.Client({ connectionString: superuserUrl });
await check.connect();
try {
  const { rows } = await check.query(
    "SELECT tenant_id, slug FROM public.${PROVISIONED_TENANTS} WHERE tenant_id = $1 OR slug = $2",
    [tenantId, slug],
  );
  if (rows.some((row) => row.tenant_id === tenantId)) throw new Error(\`Tenant \${tenantId} is already provisioned\`);
  if (rows.length > 0) {
    throw new Error(
      \`Slug \${slug} names the ${where} of tenant \${rows[0].tenant_id}. Pass another slug: npm run tenant:provision -- \${tenantId} <slug>\`,
    );
  }
} finally {
  await check.end();
}

${body}`;
}

function generateDrizzleSetup(preset: StackPreset): DbSetupFile[] {
  const files: DbSetupFile[] = [];

  if (preset.database === "mysql") {
    files.push({
      filename: "src/stratum-drizzle.ts",
      content: `// Drizzle ORM with Stratum tenant-scoped queries (MySQL)
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";

const connection = await mysql.createConnection({
  uri: process.env.DATABASE_URL,
});

export const db = drizzle(connection);

// For tenant scoping, prefix table access with the tenant database name
// or use the @stratum-hq/mysql adapter for automatic routing.
`,
    });
  } else {
    files.push({
      filename: "src/stratum-drizzle.ts",
      content: `// Drizzle ORM with Stratum tenant-scoped queries
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { drizzleWithTenant } from "@stratum-hq/db-adapters";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export const db = drizzle(pool);

// Create a tenant-scoped Drizzle instance.
// Queries are automatically filtered by RLS policy.
export function createTenantDb(getTenantId: () => string) {
  return drizzleWithTenant(db, getTenantId, pool);
}

// Usage: run tenant queries inside transaction() so the tenant context and
// the query share one connection.
// const tenantDb = createTenantDb(() => currentTenantId);
// const rows = await tenantDb.transaction((tx) => tx.select().from(orders));

export { pool };
`,
    });
  }

  files.push({
    filename: "src/schema.ts",
    content: drizzleSchema(preset),
  });

  // drizzle-kit creates tables, so on PostgreSQL it connects as the superuser
  // in DATABASE_SUPERUSER_URL, kept for migrations. A table the app role owned
  // would not be subject to its own RLS policies; init.sql grants the app role
  // access to the tables the superuser creates.
  files.push({
    filename: "drizzle.config.ts",
    content: `import type { Config } from "drizzle-kit";

export default {
  schema: "./src/schema.ts",
  out: "./drizzle",
  ${preset.database === "mysql" ? 'dialect: "mysql",' : `dialect: "postgresql",
  // drizzle-kit reads and changes only these schemas.
  schemaFilter: ["${PRISMA_APP_SCHEMA}"],`}
  dbCredentials: {
    url: ${preset.database === "mysql" ? "process.env.DATABASE_URL!" : "(process.env.DATABASE_SUPERUSER_URL ?? process.env.DATABASE_URL)!"},
  },
} satisfies Config;
`,
  });

  if (preset.database === "postgres") {
    files.push({ filename: "sql/rls.sql", content: DRIZZLE_RLS_SQL });
    files.push({ filename: "scripts/db-push.mjs", content: DRIZZLE_DB_PUSH });
    files.push({ filename: "scripts/check-push.mjs", content: DRIZZLE_CHECK_PUSH });
  }

  return files;
}

/** src/schema.ts, the Drizzle table definitions that drizzle.config.ts points at. */
function drizzleSchema(preset: StackPreset): string {
  if (preset.database === "mysql") {
    return `// Drizzle table definitions. drizzle.config.ts reads this file.
import { mysqlTable, varchar, text, timestamp } from "drizzle-orm/mysql-core";

// An example tenant-scoped table: every row carries the tenant it belongs to.
export const notes = mysqlTable("notes", {
  id: varchar("id", { length: 36 }).primaryKey(),
  tenantId: varchar("tenant_id", { length: 36 }).notNull(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
`;
  }
  return `// Drizzle table definitions. drizzle.config.ts reads this file.
import { sql } from "drizzle-orm";
import { pgSchema, pgPolicy, uuid, text, timestamp, index } from "drizzle-orm/pg-core";

// The tenant a query runs for: app.current_tenant_id, which createTenantDb in
// src/stratum-drizzle.ts sets. NULLIF turns the '' that a pooled connection
// reads after a tenant transaction into NULL, which matches no rows.
const currentTenant = sql\`NULLIF(current_setting('app.current_tenant_id', true), '')::uuid\`;

// An example tenant-scoped table: every row carries the tenant it belongs to,
// and the tenant_isolation policy lets a query see and write only the rows of
// its tenant. drizzle-kit turns on row-level security for a table with a
// policy. Each tenant-scoped table needs the same policy, here and in
// sql/rls.sql: a table without one is not filtered by tenant. The superuser
// that runs drizzle-kit owns the table, so the policy applies to the app role.
//
// Define every table of the application in the ${PRISMA_APP_SCHEMA} schema, with
// appSchema.table. Stratum's own tables, such as tenants, are in public, and
// Stratum creates them. drizzle.config.ts limits drizzle-kit to this schema.
export const appSchema = pgSchema("${PRISMA_APP_SCHEMA}");

export const notes = appSchema.table(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("notes_tenant_id_idx").on(table.tenantId),
    pgPolicy("tenant_isolation", {
      as: "permissive",
      for: "all",
      using: sql\`\${table.tenantId} = \${currentTenant}\`,
      withCheck: sql\`\${table.tenantId} = \${currentTenant}\`,
    }),
  ],
);
`;
}

function generateSequelizeSetup(preset: StackPreset): DbSetupFile[] {
  if (preset.database === "mysql") {
    return [
      { filename: "src/stratum-tenant-id.ts", content: MYSQL_TENANT_ID_CHECK },
      { filename: "src/stratum-sequelize.ts", content: SEQUELIZE_MYSQL_SHARED },
    ];
  }
  const dialect = "postgres";

  return [
    {
      filename: "src/stratum-sequelize.ts",
      content: `// Sequelize with Stratum tenant-scoped queries
import { Sequelize, DataTypes, Model${preset.database === "postgres" ? ", type Transaction" : ""} } from "sequelize";

const sequelize = new Sequelize(process.env.DATABASE_URL!, {
  dialect: "${dialect}",
  logging: false,
});

// An example tenant-scoped model: the notes table that init.sql creates with
// its row-level security policy. Stratum's own tables, such as tenants, are
// created by Stratum, not here.
class Note extends Model {}
Note.init(
  {
    id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
    tenantId: { type: DataTypes.UUID, allowNull: false },
    body: { type: DataTypes.TEXT, allowNull: false },
  },
  { sequelize, tableName: "notes", underscored: true, updatedAt: false },
);

${SEQUELIZE_POSTGRES_SCOPE}
export { sequelize, Note };
`,
    },
  ];
}

// The row-level security policies of init.sql read app.current_tenant_id, so
// a tenant query runs in a transaction that sets it.
const SEQUELIZE_POSTGRES_SCOPE = `// Run fn in a transaction that sets app.current_tenant_id, the setting that
// the row-level security policies in init.sql read. The setting ends with the
// transaction, so pass the transaction to every tenant query.
export async function withTenantScope<T>(
  tenantId: string,
  fn: (transaction: Transaction) => Promise<T>,
): Promise<T> {
  return sequelize.transaction(async (transaction) => {
    await sequelize.query("SELECT set_config('app.current_tenant_id', $1, true)", {
      bind: [tenantId],
      transaction,
    });
    return fn(transaction);
  });
}

// Usage:
// const notes = await withTenantScope(currentTenantId, (transaction) =>
//   sequelize.query("SELECT * FROM notes", { transaction }),
// );
`;

function generateKnexSetup(preset: StackPreset): DbSetupFile[] {
  const mysql = preset.database === "mysql";
  const client = mysql ? "mysql2" : "pg";
  const migrationsRunAs = mysql
    ? `create tables, so they run as the admin user in DATABASE_SUPERUSER_URL: the
// app user cannot create tables.`
    : `create tables, so they run as the superuser in DATABASE_SUPERUSER_URL: the
// app role cannot create tables, and must not own them.`;

  const files: DbSetupFile[] = [
    {
      filename: "knexfile.ts",
      content: `// Knex configuration for Stratum
import type { Knex } from "knex";

// The knex CLI (npx knex migrate:latest) reads the default export. Migrations
// ${migrationsRunAs}
const config: Knex.Config = {
  client: "${client}",
  connection: process.env.DATABASE_SUPERUSER_URL,
  migrations: {
    directory: "./migrations",
    extension: "ts",
  },
};

export default config;

// The app connects as the app ${mysql ? "user" : "role"} in DATABASE_URL (src/stratum-knex.ts).
export const appConfig: Knex.Config = {
  client: "${client}",
  connection: process.env.DATABASE_URL,
};
`,
    },
    {
      filename: "src/stratum-knex.ts",
      content: mysql ? KNEX_MYSQL_SHARED : KNEX_POSTGRES_SCOPE,
    },
  ];
  if (mysql) files.push({ filename: "src/stratum-tenant-id.ts", content: MYSQL_TENANT_ID_CHECK });
  return files;
}

// PostgreSQL does not accept a bind parameter in SET, so the generated code
// calls set_config. The third argument (is_local = true) ends the setting with
// the transaction, so a pooled connection never keeps another tenant's ID.
const KNEX_POSTGRES_SCOPE = `// Knex with Stratum tenant-scoped queries
import createKnex, { type Knex } from "knex";
import { appConfig } from "../knexfile.js";

const knex = createKnex(appConfig);

// Run fn in a transaction that sets app.current_tenant_id, the setting that
// the RLS policies read. The setting ends with the transaction, so run every
// tenant query through trx, not through knex.
export async function withTenantScope<T>(
  tenantId: string,
  fn: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return knex.transaction(async (trx) => {
    await trx.raw("SELECT set_config('app.current_tenant_id', ?, true)", [tenantId]);
    return fn(trx);
  });
}

// Usage:
// const orders = await withTenantScope(currentTenantId, (trx) => trx("orders").select());

export { knex };
`;

// @stratum-hq/mongodb has no Mongoose connection helper. The generated code uses
// Mongoose directly and copies the tenant names of the @stratum-hq/mongodb
// adapters, so MongoDatabaseAdapter and MongoCollectionAdapter find the same
// data, for example for purgeTenantData.
function generateMongooseSetup(preset: StackPreset): DbSetupFile[] {
  const collection = preset.strategy === "collection";
  const tenantAccess = collection
    ? `// Return the tenant's model for a base collection. The tenant's documents are
// in the collection {baseCollection}_{slug}, the name that
// MongoCollectionAdapter from @stratum-hq/mongodb uses. Pass the tenant ID of
// a verified token.
export async function getTenantModel<T>(
  baseCollection: string,
  schema: mongoose.Schema<T>,
  tenantId: string,
) {
  const name = \`\${baseCollection}_\${await tenantSlug(tenantId)}\`;
  return mainConnection.models[name] ?? mainConnection.model(name, schema, name);
}

// Usage:
// const Order = await getTenantModel("orders", OrderSchema, tenantId);
// const orders = await Order.find();`
    : `// Return a connection to the tenant's own database. The database name is
// stratum_tenant_{slug}, the name that MongoDatabaseAdapter from
// @stratum-hq/mongodb uses. useCache returns the same connection on each call.
// Pass the tenant ID of a verified token.
export async function getTenantConnection(tenantId: string) {
  return mainConnection.useDb(\`stratum_tenant_\${await tenantSlug(tenantId)}\`, { useCache: true });
}

// Usage:
// const conn = await getTenantConnection(tenantId);
// const Order = conn.model("Order", OrderSchema);
// const orders = await Order.find();`;

  return [
    {
      filename: "src/stratum-mongoose.ts",
      content: `// Mongoose with Stratum multi-tenant support
import mongoose from "mongoose";

// The app user in MONGODB_URI, which npm run db:init creates. It reads and
// writes the tenants' data and only reads the routing records.
const mainConnection = mongoose.createConnection(
  process.env.MONGODB_URI || "mongodb://localhost:27017/main",
);

// A tenant slug becomes part of a MongoDB name, so it must match the Stratum
// slug rule: a lowercase letter, then lowercase letters, digits or underscores.
const SLUG_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

function assertSlug(tenantSlug: string): string {
  if (!SLUG_PATTERN.test(tenantSlug)) {
    throw new Error(\`Invalid tenant slug: "\${tenantSlug}"\`);
  }
  return tenantSlug;
}

/**
 * The slug of the tenant with this ID, which names its ${collection ? "collections" : "database"}. npm run
 * tenant:provision records it in the tenants collection of the {database}_routing
 * database, which the app user can only read. Pass only the tenant_id claim
 * of a verified token, as the generated server resolves it. Never take the
 * slug from the request, such as its host name or the x-tenant-slug header:
 * any caller can choose those. Throws when no tenant with this ID is
 * provisioned.
 */
export async function tenantSlug(tenantId: string): Promise<string> {
  if (typeof tenantId !== "string") throw new Error("The tenant ID must be a string");
  await mainConnection.asPromise();
  const record = await mainConnection
    .useDb(\`\${mainConnection.name}_routing\`, { useCache: true })
    .collection<{ _id: string; slug: string }>("tenants")
    .findOne({ _id: tenantId });
  if (!record) throw new Error(\`No provisioned tenant has the ID \${tenantId}\`);
  return assertSlug(record.slug);
}

${tenantAccess}

// Define schemas that work across tenant connections
export const TenantSchema = new mongoose.Schema({
  name: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
});

export { mainConnection };
`,
    },
    { filename: "scripts/db-init.mjs", content: mongoDbInitScript(collection) },
    { filename: "scripts/provision-tenant.mjs", content: mongoProvisionScript(collection) },
  ];
}

/** The actions the app user gets on tenant data: no drop, rename or user administration. */
const MONGO_DATA_ACTIONS = `["find", "insert", "update", "remove", "createCollection", "createIndex"]`;

/** Reads the app user and its databases from MONGODB_URI, in the MongoDB scripts. */
const MONGO_SCRIPT_SETTINGS = `for (const key of ["MONGODB_URI", "MONGODB_ADMIN_URI"]) {
  if (!process.env[key]) throw new Error(\`\${key} must be set (see .env.example)\`);
}
// MONGODB_URI names the app user, its password, the app's database and the
// database the user is defined in (authSource).
const appUri = new URL(process.env.MONGODB_URI);
const appUser = decodeURIComponent(appUri.username);
const appDb = decodeURIComponent(appUri.pathname.slice(1));
const authDb = appUri.searchParams.get("authSource") ?? appDb;
if (!appUser || !appDb) throw new Error("MONGODB_URI must name the app user and the app's database");
// The tenants collection of this database records each provisioned tenant.
const routingDb = \`\${appDb}_routing\`;
const DATA_ACTIONS = ${MONGO_DATA_ACTIONS};`;

/** scripts/db-init.mjs of the MongoDB presets: creates the app user as the admin user. */
function mongoDbInitScript(collection: boolean): string {
  return `// Creates the app user in MONGODB_URI, as the admin user in MONGODB_ADMIN_URI.
// Run it after the database starts: npm run db:init. You can run it again: it
// keeps a role and a user that exist, and adds what is missing.
//
// The app user gets a role of its own. It reads the routing records, which
// npm run tenant:provision keeps, and ${collection ? "it reads and writes the tenants' collections\n// in the app's database" : "it reads and writes each tenant's database,\n// which npm run tenant:provision grants it"}. It cannot drop or rename anything or
// manage users.
import mongoose from "mongoose";

${MONGO_SCRIPT_SETTINGS}

const admin = await mongoose.createConnection(process.env.MONGODB_ADMIN_URI).asPromise();
try {
  // A role that names other databases must be defined in admin.
  const adminDb = admin.useDb("admin").db;
  const privileges = [
    { resource: { db: routingDb, collection: "tenants" }, actions: ["find"] },${
      collection
        ? `
    { resource: { db: appDb, collection: "" }, actions: DATA_ACTIONS },`
        : ""
    }
  ];
  const { roles } = await adminDb.command({ rolesInfo: appUser });
  if (roles.length === 0) {
    await adminDb.command({ createRole: appUser, privileges, roles: [] });
  } else {
    // A grant keeps the other privileges of the role, such as those of tenant:provision.
    await adminDb.command({ grantPrivilegesToRole: appUser, privileges });
  }
  const { users } = await admin.useDb(authDb).db.command({ usersInfo: appUser });
  if (users.length === 0) {
    await admin.useDb(authDb).db.command({
      createUser: appUser,
      pwd: decodeURIComponent(appUri.password),
      roles: [{ role: appUser, db: "admin" }],
    });
  }
  // Each tenant ID and each slug is recorded once.
  await admin.useDb(routingDb).db.collection("tenants").createIndex({ slug: 1 }, { unique: true });
} finally {
  await admin.close();
}
console.log(\`The app user \${appUser} is ready\`);
`;
}

/** scripts/provision-tenant.mjs of the MongoDB presets: records one tenant, as the admin user. */
function mongoProvisionScript(collection: boolean): string {
  return `// Provisions one tenant: ${collection ? "" : "gives the app user read and write access to the\n// tenant's own database (stratum_tenant_{slug}), and "}records the tenant's slug in the
// tenants collection of the {database}_routing database, where the app looks it up.
//
//   npm run tenant:provision -- <tenant-id> <slug>
//
// <tenant-id> is the tenant_id claim of the tenant's tokens. <slug> names the
// tenant's ${collection ? "collections ({collection}_{slug})" : "database"}: a lowercase letter, then lowercase letters, digits
// or underscores. It runs as the admin user in MONGODB_ADMIN_URI, never as the
// app user in MONGODB_URI. If it fails, it removes what it created, so you can
// run it again.
import mongoose from "mongoose";

const [tenantId, slug] = process.argv.slice(2);
if (!tenantId || !slug) {
  console.error("Usage: npm run tenant:provision -- <tenant-id> <slug>");
  process.exit(1);
}
if (!/^[\\x21-\\x7e]{1,64}$/.test(tenantId)) throw new Error(\`Invalid tenant ID: \${tenantId}\`);
// The Stratum slug rule, which @stratum-hq/mongodb checks too.
if (!/^[a-z][a-z0-9_]{0,62}$/.test(slug)) throw new Error(\`Invalid tenant slug: \${slug}\`);${
    collection
      ? ""
      : `
const database = \`stratum_tenant_\${slug}\`;
// MongoDB database names have fewer than 64 characters.
if (database.length > 63) throw new Error(\`Slug \${slug} is too long: \${database} has more than 63 characters\`);`
  }

${MONGO_SCRIPT_SETTINGS}

const admin = await mongoose.createConnection(process.env.MONGODB_ADMIN_URI).asPromise();
try {
  // Each tenant ID and each slug is provisioned once: a tenant that got a
  // slug another tenant had would reach that tenant's ${collection ? "collections" : "database"}.
  const tenants = admin.useDb(routingDb).db.collection("tenants");
  if (await tenants.findOne({ $or: [{ _id: tenantId }, { slug }] })) {
    throw new Error(\`Tenant \${tenantId} or slug \${slug} is already provisioned\`);
  }
  // Data under the slug's name may be another tenant's.${
    collection
      ? `
  const taken = await admin.db.listCollections({ name: { $regex: \`_\${slug}$\` } }).toArray();
  if (taken.length > 0) throw new Error(\`Collections named for slug \${slug} exist: \${taken.map((c) => c.name).join(", ")}\`);

  await tenants.insertOne({ _id: tenantId, slug, provisionedAt: new Date() });`
      : `
  const { databases } = await admin.db.admin().listDatabases({ nameOnly: true });
  if (databases.some((d) => d.name === database)) throw new Error(\`Database \${database} exists\`);

  // The app user's role, which npm run db:init defined in admin.
  const role = admin.useDb("admin").db;
  const privileges = [{ resource: { db: database, collection: "" }, actions: DATA_ACTIONS }];
  await role.command({ grantPrivilegesToRole: appUser, privileges });
  try {
    await tenants.insertOne({ _id: tenantId, slug, provisionedAt: new Date() });
  } catch (err) {
    await role.command({ revokePrivilegesFromRole: appUser, privileges });
    throw err;
  }`
  }
} finally {
  await admin.close();
}
console.log(\`Provisioned tenant \${tenantId} as \${slug}\`);
`;
}

function generatePgSetup(preset: StackPreset): DbSetupFile[] {
  if (preset.database === "mysql") {
    return generateMysqlSetup(preset);
  }

  if (isIsolatedPostgres(preset)) {
    return [
      { filename: "src/stratum-tenant.ts", content: TENANT_SLUG_LOOKUP },
      { filename: "src/stratum-db.ts", content: pgIsolatedClient(preset.strategy) },
      { filename: "sql/tenant.sql", content: PG_TENANT_SQL },
      { filename: "scripts/provision-tenant.mjs", content: provisionTenantScript(preset) },
    ];
  }

  return [
    {
      filename: "src/stratum-db.ts",
      content: `// PostgreSQL client with Stratum tenant-scoped queries
import { Pool } from "pg";
import { createTenantPool } from "@stratum-hq/db-adapters";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Create a tenant-scoped pool.
// Each query runs in a transaction that sets app.current_tenant_id, the
// setting that the RLS policies read.
export function getTenantPool(tenantId: string) {
  return createTenantPool(pool, () => tenantId);
}

// Usage:
// const tenantPool = getTenantPool(currentTenantId);
// const { rows } = await tenantPool.query("SELECT * FROM notes");

export { pool };
`,
    },
  ];
}

// ─── MySQL ───────────────────────────────────────────────────────────────────
// The MySQL presets route each tenant with the @stratum-hq/mysql adapter of
// the strategy: MysqlDatabaseAdapter (a database per tenant) or
// MysqlTableAdapter (a copy of each table per tenant). Both take the tenant's
// slug, which the generated code looks up in _stratum_tenants by the tenant ID
// of the verified token.

function generateMysqlSetup(preset: StackPreset): DbSetupFile[] {
  if (preset.strategy === "shared") {
    return [
      { filename: "src/stratum-tenant-id.ts", content: MYSQL_TENANT_ID_CHECK },
      { filename: "src/stratum-db.ts", content: MYSQL_SHARED_CLIENT },
    ];
  }
  const database = preset.strategy === "database";
  return [
    { filename: "src/stratum-tenant-id.ts", content: MYSQL_TENANT_ID_CHECK },
    { filename: "src/stratum-tenant.ts", content: mysqlTenantLookup(database ? "database" : "tables") },
    { filename: "src/stratum-db.ts", content: database ? MYSQL_DATABASE_CLIENT : MYSQL_TABLE_CLIENT },
    { filename: "sql/tenant.sql", content: database ? MYSQL_DATABASE_TENANT_SQL : MYSQL_TABLE_TENANT_SQL },
    { filename: "scripts/provision-tenant.mjs", content: mysqlProvisionScript(database) },
  ];
}

function mysqlTenantLookup(where: string): string {
  return `// Maps a verified tenant ID to the tenant's slug. The slug names the tenant's
// own database (stratum_tenant_{slug}) or tables ({table}_{slug}).
import mysql, { type RowDataPacket } from "mysql2/promise";
import { checkedTenantId } from "./stratum-tenant-id.js";

// The app's own database, as the app user in DATABASE_URL.
export const pool = mysql.createPool({ uri: process.env.DATABASE_URL! });

/**
 * The slug of the tenant with this ID, from _stratum_tenants, where npm run
 * tenant:provision records it. Pass only the tenant_id claim of a verified
 * token, as the generated server resolves it. Never take the slug from the
 * request, such as its host name or a header: any caller can choose those.
 * Throws when the ID is not a valid tenant ID (see checkedTenantId), or when
 * no tenant with this ID is provisioned.
 *
 * Do not change a slug in _stratum_tenants: the names of the tenant's
 * ${where} are fixed at provisioning and do not follow the slug.
 */
export async function tenantSlug(tenantId: string): Promise<string> {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT slug FROM _stratum_tenants WHERE id = ?", [
    checkedTenantId(tenantId),
  ]);
  if (rows.length === 0) throw new Error(\`No provisioned tenant has the ID \${tenantId}\`);
  return rows[0].slug as string;
}
`;
}

// ─── MySQL shared table ──────────────────────────────────────────────────────
// All tenants share each table, and the tenant_id column of a row names its
// tenant. MySQL has no row-level security, so the generated helpers are the
// only scope: MysqlSharedAdapter (raw mysql2), withTenantScope (Knex) and
// withMysqlTenantScope (Sequelize) from @stratum-hq/mysql. They take the
// tenant ID of the verified token after checkedTenantId; no slug is looked up.

const MYSQL_TENANT_ID_CHECK = `// Checks a tenant ID before the app uses it in a query.
//
// The tenant ID columns of init.sql compare with ascii_bin. ascii_bin
// compares letter case exactly, but it is a PAD SPACE collation: it ignores
// trailing spaces, so "a " equals "a". This check, not the collation,
// refuses such variants.

/**
 * Returns tenantId when it can name exactly one tenant: 1 to 36 printable
 * ASCII characters without spaces, such as a UUID. Pass only the tenant_id
 * claim of a verified token. Never take the tenant from the request, such as its host
 * name or a header: any caller can choose those.
 *
 * @throws Error when tenantId does not fit the tenant_id column.
 */
export function checkedTenantId(tenantId: unknown): string {
  if (typeof tenantId !== "string" || !/^[\\x21-\\x7e]{1,36}$/.test(tenantId)) {
    throw new Error(\`Invalid tenant ID: \${JSON.stringify(tenantId)}\`);
  }
  return tenantId;
}
`;

const MYSQL_SHARED_CLIENT = `// MySQL client with Stratum shared-table isolation: all tenants share each
// table, and the tenant_id column of a row names its tenant.
import mysql from "mysql2/promise";
import { MysqlSharedAdapter } from "@stratum-hq/mysql";
import { checkedTenantId } from "./stratum-tenant-id.js";

// The app's database, as the app user in DATABASE_URL. A query you send to
// the pool itself is not scoped: write its tenant_id condition yourself.
export const pool = mysql.createPool({ uri: process.env.DATABASE_URL! });

// Not exported: the adapter also runs raw SQL without the tenant condition.
const adapter = new MysqlSharedAdapter({
  pool,
  databaseName: decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1)),
});

/** Column values that a row must have, joined with AND: { id: 1 } is \`id = 1\`. */
type Conditions = Record<string, unknown>;

/**
 * The scoped queries of MysqlSharedAdapter for one tenant. Each query reads
 * or changes only the rows whose tenant_id is the tenant's, insert() sets
 * tenant_id, and update() never changes it. Pass only the tenant_id claim of
 * a verified token.
 */
export function tenantDb(tenantId: string) {
  const id = checkedTenantId(tenantId);
  return {
    select: (table: string, conditions?: Conditions, columns?: string[]) =>
      adapter.scopedSelect(id, table, conditions, columns),
    insert: (table: string, data: Record<string, unknown>) => adapter.scopedInsert(id, table, data),
    update: (table: string, data: Record<string, unknown>, conditions: Conditions) =>
      adapter.scopedUpdate(id, table, data, conditions),
    // Without conditions, it deletes every row of the tenant in the table.
    delete: (table: string, conditions?: Conditions) => adapter.scopedDelete(id, table, conditions),
  };
}

// Usage:
// const notes = await tenantDb(tenantId).select("notes");
// await tenantDb(tenantId).insert("notes", { body: "hello" });
`;

const KNEX_MYSQL_SHARED = `// Knex with Stratum shared-table tenant scoping
import createKnex from "knex";
import { withTenantScope } from "@stratum-hq/mysql";
import { appConfig } from "../knexfile.js";
import { checkedTenantId } from "./stratum-tenant-id.js";

// The app user in DATABASE_URL. A query through knex itself, knex.raw()
// included, is not scoped: query tenant tables through tenantKnex().
export const knex = createKnex(appConfig);

/**
 * A Knex table builder for one tenant: tenantKnex(tenantId)("notes"). Each
 * query reads or changes only the tenant's rows, insert() sets tenant_id, and
 * update() never changes it. Joins, unions, upserts, truncate() and modify()
 * throw. Pass only the tenant_id claim of a verified token.
 */
export function tenantKnex(tenantId: string) {
  return withTenantScope(knex, checkedTenantId(tenantId));
}

// Usage:
// const notes = await tenantKnex(tenantId)("notes").select("id", "body");
// await tenantKnex(tenantId)("notes").insert({ body: "hello" });
`;

const SEQUELIZE_MYSQL_SHARED = `// Sequelize with Stratum shared-table tenant scoping
import { Sequelize, DataTypes, Model, type Transaction } from "sequelize";
import { withMysqlTenantScope } from "@stratum-hq/mysql";
import { checkedTenantId } from "./stratum-tenant-id.js";

// The app user in DATABASE_URL. Raw sequelize.query() is not scoped.
const sequelize = new Sequelize(process.env.DATABASE_URL!, {
  dialect: "mysql",
  logging: false,
});

// An example tenant model: the notes table that init.sql creates. Its
// tenantId attribute maps to the tenant_id column, so withTenantScope scopes
// it. A model without a tenant_id column is not scoped.
class Note extends Model {}
Note.init(
  {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(36), allowNull: false },
    body: { type: DataTypes.TEXT, allowNull: false },
  },
  { sequelize, tableName: "notes", underscored: true, updatedAt: false },
);

/**
 * Runs fn in a transaction in which every model with a tenant_id column is
 * scoped to one tenant. In fn, reads, updates and deletes see only the
 * tenant's rows, and creates set tenant_id. upsert() and truncate() are
 * refused. Pass the transaction to every query in fn. Pass only the
 * tenant_id claim of a verified token.
 */
export async function withTenantScope<T>(
  tenantId: string,
  fn: (transaction: Transaction) => Promise<T>,
): Promise<T> {
  return withMysqlTenantScope(sequelize, checkedTenantId(tenantId), (_scoped, transaction) => fn(transaction));
}

// Usage:
// const notes = await withTenantScope(tenantId, (transaction) => Note.findAll({ transaction }));

export { sequelize, Note };
`;

const MYSQL_DATABASE_CLIENT = `// MySQL client with Stratum database-per-tenant isolation: each tenant's
// tables are in its own database, stratum_tenant_{slug}.
import mysql from "mysql2/promise";
import { MysqlDatabaseAdapter } from "@stratum-hq/mysql";
import { tenantSlug } from "./stratum-tenant.js";

// Opens one pool per tenant database, as the app user in DATABASE_URL, with
// the tenant's database name in place of the one in the URL.
export const adapter = new MysqlDatabaseAdapter({
  createPool: (uri) => mysql.createPool(uri),
  baseUri: process.env.DATABASE_URL!,
});

/** Runs one query in the tenant's database. Pass the tenant ID of a verified token. */
export async function tenantQuery<T = unknown>(tenantId: string, sql: string, params: unknown[] = []): Promise<T> {
  const slug = await tenantSlug(tenantId);
  const pool = await adapter.getPool(slug);
  try {
    const [result] = await pool.query(sql, params);
    return result as T;
  } finally {
    adapter.releasePool(slug);
  }
}

// Usage:
// const notes = await tenantQuery(tenantId, "SELECT * FROM notes");
`;

const MYSQL_TABLE_CLIENT = `// MySQL client with Stratum table-per-tenant isolation: each tenant has its
// own copy of each table, {table}_{slug}, in the app's database.
import { MysqlTableAdapter } from "@stratum-hq/mysql";
import { pool, tenantSlug } from "./stratum-tenant.js";

// Every table of sql/tenant.sql, by its name without the slug. Add each table
// you add there.
export const BASE_TABLES = ["notes"] as const;
export type BaseTable = (typeof BASE_TABLES)[number];

export const adapter = new MysqlTableAdapter({
  pool,
  databaseName: decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1)),
  baseTables: [...BASE_TABLES],
});

/**
 * Runs one query on the tenant's tables. sql gets table(), which returns the
 * escaped name of the tenant's copy of a table: name every table with
 * table("notes"), never by its plain name. Pass the tenant ID of a verified
 * token.
 */
export async function tenantQuery<T = unknown>(
  tenantId: string,
  sql: (table: (base: BaseTable) => string) => string,
  params: unknown[] = [],
): Promise<T> {
  const slug = await tenantSlug(tenantId);
  const [result] = await pool.query(sql((base) => adapter.scopedTable(slug, base)), params);
  return result as T;
}

// Usage:
// const notes = await tenantQuery(tenantId, (table) => \`SELECT * FROM \${table("notes")}\`);
`;

const MYSQL_DATABASE_TENANT_SQL = `-- The tables of one tenant. npm run tenant:provision runs this file as the
-- admin user in each new tenant's own database, so the tables need no tenant
-- column. Add your tenant tables here.
CREATE TABLE notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  body TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

const MYSQL_TABLE_TENANT_SQL = `-- The tables of one tenant. npm run tenant:provision runs this file as the
-- admin user for each new tenant, with {slug} replaced by the tenant's slug,
-- so each tenant gets its own copy of each table and the tables need no
-- tenant column. Name each table \`{table}_{slug}\`, and add {table} to
-- BASE_TABLES in src/stratum-db.ts.
CREATE TABLE \`notes_{slug}\` (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  body TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * scripts/provision-tenant.mjs of the MySQL presets: creates one tenant's
 * database or tables as the admin user, gives the app user read and write
 * access to them, and records its slug. A run that fails removes what it
 * created, so it can run again.
 */
function mysqlProvisionScript(database: boolean): string {
  const what = database
    ? "its own database (stratum_tenant_{slug}) and runs sql/tenant.sql in it"
    : "its copy of each table of sql/tenant.sql ({table}_{slug})";
  const create = database
    ? `    // Fails if the database exists: it may hold another tenant's data.
    await admin.query(\`CREATE DATABASE \\\`\${database}\\\`\`);
    created.push(\`DROP DATABASE \\\`\${database}\\\`\`);
    // In a GRANT, _ in a database name matches any character, and \\_ only _.
    const grantTarget = \`\\\`\${database.replaceAll("_", "\\\\_")}\\\`.*\`;
    await admin.query(\`GRANT SELECT, INSERT, UPDATE, DELETE ON \${grantTarget} TO ?@?\`, appUser);
    created.push(mysql.format(\`REVOKE IF EXISTS SELECT, INSERT, UPDATE, DELETE ON \${grantTarget} FROM ?@?\`, appUser));
    const databaseUrl = new URL(superuserUrl);
    databaseUrl.pathname = \`/\${database}\`;
    const tenant = await mysql.createConnection({ uri: databaseUrl.toString(), multipleStatements: true });
    try {
      await tenant.query(readFileSync("sql/tenant.sql", "utf8"));
    } finally {
      await tenant.end();
    }`
    : `    // Fails if a table exists: it may hold another tenant's data. The tables to
    // undo are the ones that this file names for the slug and that were not
    // there before it ran.
    const tenantSql = readFileSync("sql/tenant.sql", "utf8");
    const names = new Set(
      (tenantSql.match(/[^\\s\`"'.,;()]*\\{slug\\}[^\\s\`"'.,;()]*/g) ?? []).map((name) =>
        name.replaceAll("{slug}", slug).toLowerCase(),
      ),
    );
    const before = new Set(await tableNames());
    let tables = [];
    try {
      await admin.query(tenantSql.replaceAll("{slug}", slug));
    } finally {
      tables = (await tableNames()).filter((table) => !before.has(table) && names.has(table.toLowerCase()));
      for (const table of tables) created.push(\`DROP TABLE \\\`\${table}\\\`\`);
    }
    for (const table of tables) {
      await admin.query(\`GRANT SELECT, INSERT, UPDATE, DELETE ON \\\`\${table}\\\` TO ?@?\`, appUser);
      created.push(mysql.format(\`REVOKE IF EXISTS SELECT, INSERT, UPDATE, DELETE ON \\\`\${table}\\\` FROM ?@?\`, appUser));
    }`;

  return `// Provisions one tenant: creates ${what},
// gives the app user read and write access to ${database ? "it" : "them"}, and records the tenant's
// slug in _stratum_tenants, where the app looks it up.
//
//   npm run tenant:provision -- <tenant-id> <slug>
//
// <tenant-id> is the tenant_id claim of the tenant's tokens. <slug> names the
// tenant's ${database ? "database" : "tables"}: a lowercase letter, then lowercase letters, digits or
// underscores. It runs as the admin user in DATABASE_SUPERUSER_URL, never as
// the app user in DATABASE_URL. If it fails, it removes what it created, so
// you can run it again.
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";

const [tenantId, slug] = process.argv.slice(2);
if (!tenantId || !slug) {
  console.error("Usage: npm run tenant:provision -- <tenant-id> <slug>");
  process.exit(1);
}
// _stratum_tenants.id holds at most 36 ASCII characters, such as a UUID.
if (!/^[\\x21-\\x7e]{1,36}$/.test(tenantId)) throw new Error(\`Invalid tenant ID: \${tenantId}\`);
// The Stratum slug rule, which @stratum-hq/mysql checks too.
if (!/^[a-z][a-z0-9_]{0,62}$/.test(slug)) throw new Error(\`Invalid tenant slug: \${slug}\`);${
    database
      ? `
const database = \`stratum_tenant_\${slug}\`;
// MySQL database names are at most 64 characters.
if (database.length > 64) throw new Error(\`Slug \${slug} is too long: \${database} has more than 64 characters\`);`
      : ""
  }
for (const key of ["DATABASE_URL", "DATABASE_SUPERUSER_URL"]) {
  if (!process.env[key]) throw new Error(\`\${key} must be set (see .env.example)\`);
}
const superuserUrl = process.env.DATABASE_SUPERUSER_URL;

// The app user as MySQL names it, user@host, for the grants.
const app = await mysql.createConnection({ uri: process.env.DATABASE_URL });
const [[{ user: currentUser }]] = await app.query("SELECT CURRENT_USER() AS user");
await app.end();
const at = currentUser.lastIndexOf("@");
const appUser = [currentUser.slice(0, at), currentUser.slice(at + 1)];

const admin = await mysql.createConnection({ uri: superuserUrl, multipleStatements: true });${
    database
      ? ""
      : `
const tableNames = async () =>
  (await admin.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"))[0].map(
    (row) => row.name,
  );`
  }
// Statements that undo what this run created, run in reverse if it fails.
const created = [];
try {
  // One run at a time. MySQL releases the lock when the connection ends.
  const [[{ locked }]] = await admin.query(
    "SELECT GET_LOCK(SHA2(CONCAT('stratum tenant:provision ', DATABASE()), 256), 60) AS locked",
  );
  if (locked !== 1) throw new Error("Another tenant:provision run is active. Run this one again when it ends.");

  // Each tenant ID and each slug is provisioned once: a tenant that got a
  // slug another tenant had would reach that tenant's ${database ? "database" : "tables"}.
  const [existing] = await admin.query("SELECT id FROM _stratum_tenants WHERE id = ? OR slug = ?", [tenantId, slug]);
  if (existing.length > 0) throw new Error(\`Tenant \${tenantId} or slug \${slug} is already provisioned\`);

  try {
${create}

    await admin.query("INSERT INTO _stratum_tenants (id, name, slug) VALUES (?, ?, ?)", [tenantId, slug, slug]);
  } catch (err) {
    for (const statement of created.reverse()) await admin.query(statement);
    throw err;
  }
} finally {
  await admin.end();
}
console.log(\`Provisioned tenant \${tenantId} as \${slug}\`);
`;
}
