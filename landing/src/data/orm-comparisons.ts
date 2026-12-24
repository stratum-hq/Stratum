export interface ORMComparison {
  slug: string;
  name: string;
  tagline: string;
  description: string;
  features: { capability: string; orm: string; stratum: string; verdict: "good" | "neutral" | "bad" }[];
  codeExample: {
    filename: string;
    code: string;
  };
  gotchas?: string[];
  /** The docs page that shows the setup step by step. */
  docsGuide: { label: string; href: string };
}

export const prisma: ORMComparison = {
  slug: "prisma",
  docsGuide: { label: "Prisma and PostgreSQL RLS guide", href: "https://docs.stratum-hq.org/guides/prisma-rls/" },
  name: "Prisma",
  tagline: "Type-safe ORM with declarative schema",
  description: `Prisma is the most popular TypeScript ORM, known for its type-safe client and declarative schema language. Stratum works alongside Prisma. It does not replace it. Prisma handles your application's data modeling and queries. Stratum handles tenant hierarchy, config inheritance, isolation strategy, and compliance operations on the same PostgreSQL database.`,
  features: [
    { capability: "Schema management", orm: "Prisma Migrate (declarative)", stratum: "Stratum manages tenant tables only", verdict: "good" },
    { capability: "RLS isolation", orm: "Manual: raw SQL in migrations", stratum: "Automatic policy generation per tenant", verdict: "good" },
    { capability: "Schema-per-tenant", orm: "Multiple PrismaClient instances", stratum: "SchemaPrismaAdapter: one cached client for each tenant schema", verdict: "good" },
    { capability: "Tenant context in queries", orm: "Manual where: { tenantId } on every query", stratum: "Automatic via RLS or a client for the tenant schema", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in, root-to-leaf resolution", verdict: "good" },
    { capability: "Audit logging", orm: "Prisma middleware (manual)", stratum: "Every mutation, actor-attributed", verdict: "good" },
    { capability: "GDPR export/purge", orm: "Build it yourself", stratum: "Built-in per-tenant operations", verdict: "good" },
    { capability: "Type safety", orm: "Full generated types", stratum: "TypeScript types + Zod schemas", verdict: "good" },
  ],
  codeExample: {
    filename: "prisma-with-stratum.ts",
    code: `<span class="kw">import</span> { PrismaPg } <span class="kw">from</span> <span class="str">"@prisma/adapter-pg"</span>;
<span class="kw">import</span> { PrismaClient } <span class="kw">from</span> <span class="str">"./generated/prisma/client"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;

<span class="cm">// Prisma 7 handles your app schema</span>
<span class="kw">const</span> prisma = <span class="kw">new</span> <span class="fn">PrismaClient</span>({
  adapter: <span class="kw">new</span> <span class="fn">PrismaPg</span>({ connectionString: process.env.DATABASE_URL }),
});

<span class="cm">// Stratum handles tenancy on the same database</span>
<span class="cm">// The admin login: only Stratum uses it</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="cm">// The application login, for your own queries</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool, autoMigrate: <span class="num">true</span> });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// Create tenant hierarchy</span>
<span class="kw">const</span> org = <span class="kw">await</span> stratum.<span class="fn">createTenant</span>({ name: <span class="str">"Acme"</span>, slug: <span class="str">"acme"</span> });

<span class="cm">// Use Prisma for app queries, Stratum for tenant ops</span>
<span class="kw">const</span> users = <span class="kw">await</span> prisma.user.<span class="fn">findMany</span>({
  where: { tenantId: org.id }
});`,
  },
  gotchas: [
    "Prisma Migrate and Stratum migrations are independent. Run both during deployment.",
    "When using schema-per-tenant isolation, Prisma needs a separate client per schema or use $executeRaw to SET search_path.",
    "Prisma's connection pool and Stratum's pool are separate. Configure both for your connection limit.",
  ],
};

export const drizzle: ORMComparison = {
  slug: "drizzle",
  docsGuide: { label: "Drizzle ORM guide", href: "https://docs.stratum-hq.org/guides/drizzle-multitenancy/" },
  name: "Drizzle",
  tagline: "Lightweight TypeScript ORM with SQL-like syntax",
  description: `Drizzle ORM is a lightweight, SQL-first TypeScript ORM. Its thin abstraction over SQL makes it a natural fit for Stratum's PostgreSQL-native features. Drizzle handles your schema and queries. Stratum handles tenant hierarchy, config, isolation, and compliance, both operating on the same database without conflicts.`,
  features: [
    { capability: "Schema management", orm: "Drizzle Kit (push/migrate)", stratum: "Stratum manages tenant tables only", verdict: "good" },
    { capability: "RLS isolation", orm: "Manual via sql`` template", stratum: "Automatic policy generation", verdict: "good" },
    { capability: "Schema-per-tenant", orm: "Schema parameter in table definitions", stratum: "Automatic search_path switching", verdict: "good" },
    { capability: "Raw SQL access", orm: "First-class: sql`` tagged templates", stratum: "Uses pg Pool directly", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in, root-to-leaf resolution", verdict: "good" },
    { capability: "Audit logging", orm: "Build it yourself", stratum: "Every mutation, actor-attributed", verdict: "good" },
    { capability: "Connection overhead", orm: "Shares pg Pool", stratum: "Shares pg Pool", verdict: "good" },
    { capability: "Bundle size", orm: "Minimal (~30KB)", stratum: "Minimal, no heavy dependencies", verdict: "good" },
  ],
  codeExample: {
    filename: "drizzle-with-stratum.ts",
    code: `<span class="kw">import</span> { drizzle } <span class="kw">from</span> <span class="str">"drizzle-orm/node-postgres"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;

<span class="cm">// The application login, shared with Drizzle</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});

<span class="cm">// Drizzle for app queries</span>
<span class="kw">const</span> db = <span class="fn">drizzle</span>(pool);

<span class="cm">// Stratum for tenancy. Its admin login is for Stratum only.</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// Both use the same PostgreSQL connection</span>
<span class="kw">const</span> tenant = <span class="kw">await</span> stratum.<span class="fn">createTenant</span>({
  name: <span class="str">"Acme"</span>, slug: <span class="str">"acme"</span>
});`,
  },
  gotchas: [
    "Drizzle and Stratum share a pg Pool. Set pool max connections to account for both.",
    "Drizzle's schema-aware table definitions work well with Stratum's schema-per-tenant mode.",
  ],
};

export const sequelize: ORMComparison = {
  slug: "sequelize",
  docsGuide: { label: "Sequelize transaction pattern", href: "https://docs.stratum-hq.org/guides/v2-migration/#replace-the-sequelize-adapter" },
  name: "Sequelize",
  tagline: "Established Node.js ORM with Active Record pattern",
  description: `Sequelize is one of the oldest and most established Node.js ORMs, used in thousands of production applications. Stratum works alongside Sequelize, handling the multi-tenancy infrastructure that Sequelize does not provide. Sequelize manages your models and queries. Stratum manages tenant hierarchy, config, isolation, and compliance.`,
  features: [
    { capability: "Schema management", orm: "Sequelize CLI migrations", stratum: "Stratum manages tenant tables only", verdict: "good" },
    { capability: "RLS isolation", orm: "Manual: raw queries only", stratum: "Automatic policy generation", verdict: "good" },
    { capability: "Schema-per-tenant", orm: "Manual schema option per model", stratum: "No Sequelize adapter: keep the schema option", verdict: "neutral" },
    { capability: "Default scopes", orm: "defaultScope for tenant filtering", stratum: "RLS, in a transaction that sets the tenant", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in, root-to-leaf resolution", verdict: "good" },
    { capability: "Audit logging", orm: "Hooks (afterCreate, etc.)", stratum: "Every mutation, actor-attributed", verdict: "good" },
    { capability: "GDPR export/purge", orm: "Build it yourself", stratum: "Built-in per-tenant operations", verdict: "good" },
    { capability: "TypeScript support", orm: "Decorators or manual typing", stratum: "Native TypeScript + Zod", verdict: "good" },
  ],
  codeExample: {
    filename: "sequelize-with-stratum.ts",
    code: `<span class="kw">import</span> { Sequelize } <span class="kw">from</span> <span class="str">"sequelize"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;

<span class="cm">// Sequelize for your app models</span>
<span class="kw">const</span> sequelize = <span class="kw">new</span> <span class="fn">Sequelize</span>(process.env.DATABASE_URL);

<span class="cm">// Stratum for tenancy</span>
<span class="cm">// The admin login: only Stratum uses it</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="cm">// The application login, for your own queries</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// Tenant hierarchy + config, independent of Sequelize</span>
<span class="kw">const</span> root = <span class="kw">await</span> stratum.<span class="fn">createTenant</span>({
  name: <span class="str">"Enterprise Co"</span>, slug: <span class="str">"enterprise"</span>
});
<span class="kw">await</span> stratum.<span class="fn">setConfig</span>(root.id, <span class="str">"max_seats"</span>, {
  value: <span class="num">500</span>, locked: <span class="num">true</span>
});

<span class="cm">// Tenant queries: the transaction sets the tenant for the RLS policies</span>
<span class="kw">await</span> sequelize.<span class="fn">transaction</span>(<span class="kw">async</span> (transaction) => {
  <span class="kw">await</span> sequelize.<span class="fn">query</span>(<span class="str">"SELECT set_config('app.current_tenant_id', $1, true)"</span>, {
    bind: [root.id], transaction,
  });
  <span class="cm">// Pass the transaction to each query and model method</span>
  <span class="kw">await</span> sequelize.<span class="fn">query</span>(<span class="str">"SELECT * FROM orders"</span>, { transaction });
});`,
  },
  gotchas: [
    "Sequelize manages its own connection pool separate from Stratum's pg Pool.",
    "Sequelize's defaultScope tenant filtering is application-level only. Stratum's RLS enforces at the database level.",
    "A query or model method without the transaction has no tenant. Use a login that row-level security limits.",
    "When using schema-per-tenant, set Sequelize's schema option per model to match Stratum's tenant schema.",
  ],
};

export const knex: ORMComparison = {
  slug: "knex",
  docsGuide: { label: "PostgreSQL adapters", href: "https://docs.stratum-hq.org/packages/db-adapters/" },
  name: "Knex",
  tagline: "SQL query builder for Node.js",
  description: `Knex is a SQL query builder, not a full ORM, giving you direct control over your queries while handling connection pooling, migrations, and schema building. Stratum pairs naturally with Knex because both operate close to PostgreSQL. Knex builds your queries. Stratum manages tenant hierarchy, config, isolation, and compliance.`,
  features: [
    { capability: "Schema management", orm: "Knex migrations (imperative)", stratum: "Stratum manages tenant tables only", verdict: "good" },
    { capability: "RLS isolation", orm: "Manual via knex.raw()", stratum: "Automatic policy generation", verdict: "good" },
    { capability: "Schema-per-tenant", orm: "knex.withSchema() per query", stratum: "Automatic search_path switching", verdict: "good" },
    { capability: "Raw SQL access", orm: "knex.raw(): first-class", stratum: "Uses pg Pool directly", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in, root-to-leaf resolution", verdict: "good" },
    { capability: "Transaction support", orm: "knex.transaction()", stratum: "Tenant-scoped transactions", verdict: "good" },
    { capability: "GDPR export/purge", orm: "Build it yourself", stratum: "Built-in per-tenant operations", verdict: "good" },
    { capability: "Connection pooling", orm: "Tarn.js (built-in)", stratum: "pg Pool", verdict: "neutral" },
  ],
  codeExample: {
    filename: "knex-with-stratum.ts",
    code: `<span class="kw">import</span> Knex <span class="kw">from</span> <span class="str">"knex"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;

<span class="cm">// Knex for query building</span>
<span class="kw">const</span> knex = <span class="fn">Knex</span>({
  client: <span class="str">"pg"</span>,
  connection: process.env.DATABASE_URL,
});

<span class="cm">// Stratum for tenancy</span>
<span class="cm">// The admin login: only Stratum uses it</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="cm">// The application login, for your own queries</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// Use Knex for app queries</span>
<span class="kw">const</span> rows = <span class="kw">await</span> knex(<span class="str">"users"</span>)
  .<span class="fn">withSchema</span>(<span class="str">"tenant_acme"</span>)
  .<span class="fn">select</span>(<span class="str">"*"</span>);`,
  },
  gotchas: [
    "Knex and Stratum use separate connection pools. Budget your PostgreSQL max_connections accordingly.",
    "Knex's withSchema() works well with Stratum's schema-per-tenant mode.",
    "Run Knex migrations and Stratum initialization in sequence during deployment.",
  ],
};

export const mongodb: ORMComparison = {
  slug: "mongodb",
  docsGuide: { label: "MongoDB guide", href: "https://docs.stratum-hq.org/guides/mongodb/" },
  name: "MongoDB",
  tagline: "Document database with flexible schema",
  description: `MongoDB is the most widely used document database in Node.js applications. @stratum-hq/mongodb is the only Node.js multi-tenancy library that supports both PostgreSQL and MongoDB, giving teams running Mongoose or the native driver first-class tenant isolation. The control plane (tenant hierarchy, config inheritance, audit log) remains in PostgreSQL via @stratum-hq/lib. MongoDB carries your application documents, scoped per tenant through a Mongoose plugin or adapter.`,
  features: [
    { capability: "Isolation strategies", orm: "Manual where: { tenantId } on every query", stratum: "3 strategies: shared collection, collection-per-tenant, database-per-tenant", verdict: "good" },
    { capability: "Tenant scoping", orm: "Application-level only, no RLS equivalent", stratum: "Mongoose plugin auto-scopes all queries", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in via PostgreSQL control plane", verdict: "good" },
    { capability: "GDPR purge", orm: "Build it yourself", stratum: "purgeTenantData() for all 3 strategies", verdict: "good" },
    { capability: "Audit logging", orm: "Manual hooks", stratum: "Every mutation, actor-attributed (via PG control plane)", verdict: "good" },
    { capability: "Security enforcement", orm: "Application-level (no DB-level RLS)", stratum: "Application-level for shared/collection; DB-level for database-per-tenant", verdict: "neutral" },
    { capability: "Control plane", orm: "None", stratum: "PostgreSQL via @stratum-hq/lib (tenant hierarchy, config, audit)", verdict: "good" },
    { capability: "Mongoose support", orm: "Native", stratum: "Plugin for automatic tenant scoping", verdict: "good" },
  ],
  codeExample: {
    filename: "mongodb-with-stratum.ts",
    code: `<span class="kw">import</span> mongoose <span class="kw">from</span> <span class="str">"mongoose"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;
<span class="kw">import</span> { MongoSharedAdapter } <span class="kw">from</span> <span class="str">"@stratum-hq/mongodb"</span>;
<span class="kw">import</span> { MongoClient } <span class="kw">from</span> <span class="str">"mongodb"</span>;

<span class="cm">// Control plane: tenant hierarchy lives in PostgreSQL</span>
<span class="cm">// The admin login: only Stratum uses it</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="cm">// The application login, for your own queries</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// MongoDB adapter for document isolation</span>
<span class="kw">const</span> mongo = <span class="kw">new</span> <span class="fn">MongoClient</span>(process.env.MONGODB_URI);
<span class="kw">const</span> adapter = <span class="kw">new</span> <span class="fn">MongoSharedAdapter</span>({
  client: mongo, databaseName: <span class="str">"myapp"</span>,
});

<span class="cm">// Tenant created in PG control plane</span>
<span class="kw">const</span> tenant = <span class="kw">await</span> stratum.<span class="fn">createTenant</span>({
  name: <span class="str">"Acme"</span>, slug: <span class="str">"acme"</span>
});

<span class="cm">// Scoped collection auto-injects tenant_id into every query</span>
<span class="kw">const</span> orders = adapter.<span class="fn">scopedCollection</span>(tenant.id, <span class="str">"orders"</span>);
<span class="kw">await</span> orders.<span class="fn">find</span>({}); <span class="cm">// only returns this tenant's documents</span>`,
  },
  gotchas: [
    "MongoDB has no Row-Level Security equivalent; isolation is enforced at the application layer. Use database-per-tenant for sensitive data requiring physical separation.",
    "The control plane (tenant hierarchy, config, audit log) always requires PostgreSQL via @stratum-hq/lib. MongoDB carries application documents only.",
    "For shared-collection strategy, add a compound index on { tenant_id, ...queryFields } to prevent full-collection scans.",
    "Database-per-tenant requires a connection pool per tenant, so configure pool limits to avoid exhausting MongoDB connections.",
  ],
};

export const mysql: ORMComparison = {
  slug: "mysql",
  docsGuide: { label: "MySQL guide", href: "https://docs.stratum-hq.org/guides/mysql/" },
  name: "MySQL",
  tagline: "The world's most popular open-source relational database",
  description: `MySQL is the default database for millions of applications, from WordPress to Laravel to legacy enterprise systems. @stratum-hq/mysql brings Stratum's tenant isolation to MySQL with three strategies: shared table (WHERE tenant_id filtering), table-per-tenant (separate tables per tenant), and database-per-tenant (full database isolation). The control plane (tenant hierarchy, config inheritance, audit log) remains in PostgreSQL via @stratum-hq/lib. MySQL carries your application data, scoped per tenant through structured query methods or ORM integrations.`,
  features: [
    { capability: "Isolation strategies", orm: "Manual WHERE tenant_id on every query", stratum: "3 strategies: shared table, table-per-tenant, database-per-tenant", verdict: "good" },
    { capability: "Tenant scoping", orm: "Application-level only", stratum: "Structured methods auto-inject tenant_id into all queries", verdict: "good" },
    { capability: "Config inheritance", orm: "Not available", stratum: "Built-in via PostgreSQL control plane", verdict: "good" },
    { capability: "GDPR purge", orm: "Build it yourself", stratum: "purgeTenantData() for all 3 strategies", verdict: "good" },
    { capability: "ORM support", orm: "TypeORM, Knex, Sequelize (manual tenant logic)", stratum: "TypeORM subscriber, Knex helper, Sequelize adapter included", verdict: "good" },
    { capability: "Control plane", orm: "None", stratum: "PostgreSQL via @stratum-hq/lib (tenant hierarchy, config, audit)", verdict: "good" },
    { capability: "Security enforcement", orm: "Application-level (no RLS in MySQL)", stratum: "Application-level for shared/table; DB-level for database-per-tenant", verdict: "neutral" },
  ],
  codeExample: {
    filename: "mysql-with-stratum.ts",
    code: `<span class="kw">import</span> mysql <span class="kw">from</span> <span class="str">"mysql2/promise"</span>;
<span class="kw">import</span> { Pool } <span class="kw">from</span> <span class="str">"pg"</span>;
<span class="kw">import</span> { Stratum } <span class="kw">from</span> <span class="str">"@stratum-hq/lib"</span>;
<span class="kw">import</span> { MysqlSharedAdapter } <span class="kw">from</span> <span class="str">"@stratum-hq/mysql"</span>;

<span class="cm">// Control plane: tenant hierarchy lives in PostgreSQL</span>
<span class="cm">// The admin login: only Stratum uses it</span>
<span class="kw">const</span> adminPool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_ADMIN_URL,
});
<span class="cm">// The application login, for your own queries</span>
<span class="kw">const</span> pool = <span class="kw">new</span> <span class="fn">Pool</span>({
  connectionString: process.env.DATABASE_URL,
});
<span class="kw">const</span> stratum = <span class="kw">new</span> <span class="fn">Stratum</span>({ adminPool, pool });
<span class="kw">await</span> stratum.<span class="fn">initialize</span>();

<span class="cm">// MySQL adapter for application data isolation</span>
<span class="kw">const</span> mysqlPool = mysql.<span class="fn">createPool</span>(process.env.MYSQL_URL);
<span class="kw">const</span> adapter = <span class="kw">new</span> <span class="fn">MysqlSharedAdapter</span>({
  pool: mysqlPool, databaseName: <span class="str">"myapp"</span>,
});

<span class="cm">// Tenant created in PG control plane</span>
<span class="kw">const</span> tenant = <span class="kw">await</span> stratum.<span class="fn">createTenant</span>({
  name: <span class="str">"Acme"</span>, slug: <span class="str">"acme"</span>
});

<span class="cm">// Scoped queries auto-inject tenant_id</span>
<span class="kw">const</span> users = <span class="kw">await</span> adapter.<span class="fn">scopedSelect</span>(tenant.id, <span class="str">"users"</span>);
<span class="cm">// only returns this tenant's rows</span>`,
  },
  gotchas: [
    "MySQL has no Row-Level Security. Isolation is enforced at the application layer via structured query methods. Use database-per-tenant for sensitive data requiring physical separation.",
    "The control plane (tenant hierarchy, config, audit log) always requires PostgreSQL via @stratum-hq/lib. MySQL carries application data only.",
    "Database-per-tenant requires a connection pool per tenant. Configure maxPools to avoid exhausting MySQL connections. Idle pools are automatically closed after 60 seconds.",
    "The TypeORM subscriber handles writes only (auto-injects tenant_id on insert). Use the shared-table adapter for tenant-scoped reads.",
  ],
};

export const allORMs: ORMComparison[] = [prisma, drizzle, sequelize, knex, mongodb, mysql];
