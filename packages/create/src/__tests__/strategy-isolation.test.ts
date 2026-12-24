import { describe, it, expect } from "vitest";
import ts from "typescript";
import { generateDbSetup } from "../generators/db-setup.js";
import { generatePresetInitSql, tenantIsolationPolicySql } from "../generators/init-sql.js";
import { generatePresetPackageJson } from "../generators/package-json.js";
import { generatePresetReadme } from "../generators/readme.js";
import { generateMiddleware } from "../generators/middleware.js";
import { generatePresetEnv } from "../preset-project.js";
import {
  VALID_COMBINATIONS,
  formatPresetString,
  ormsFor,
  type Database,
  type StackPreset,
} from "../matrix.js";

// Each PostgreSQL strategy isolates tenants differently, so the generated
// tenant helper must match the strategy. A schema or database preset routes
// each tenant to its own schema or database and uses none of the helpers of
// the shared-table strategy. An rls preset creates the policy its helper
// depends on.

function allPresets(): StackPreset[] {
  const presets: StackPreset[] = [];
  for (const [database, config] of Object.entries(VALID_COMBINATIONS)) {
    for (const strategy of config.strategies)
      for (const orm of ormsFor(database as Database, strategy))
        for (const framework of config.frameworks)
          presets.push({ database: database as Database, strategy, orm, framework });
  }
  return presets;
}

/** Every generated file of a preset that can hold tenant code or setup text, by file name. */
function generatedFiles(preset: StackPreset): Map<string, string> {
  const files = new Map<string, string>();
  for (const f of generateDbSetup(preset)) files.set(f.filename, f.content);
  for (const f of generateMiddleware("app", preset)) files.set(f.filename, f.content);
  files.set("init.sql", generatePresetInitSql("app", preset) ?? "");
  files.set("README.md", generatePresetReadme("app", preset));
  files.set("package.json", generatePresetPackageJson("app", preset));
  files.set(".env.example", generatePresetEnv("app", preset));
  return files;
}

const postgres = allPresets().filter((p) => p.database === "postgres");
const isolated = postgres.filter((p) => p.strategy === "schema" || p.strategy === "database");
const rls = postgres.filter((p) => p.strategy === "rls");

const SHARED_TABLE_HELPERS = [
  "prismaWithTenant",
  "createTenantPool",
  "drizzleWithTenant",
  "sequelizeWithTenantScope",
  "set_config",
  "app.current_tenant_id",
];

const ADAPTER: Record<string, Record<string, string>> = {
  schema: { prisma: "SchemaPrismaAdapter", pg: "SchemaRawAdapter" },
  database: { prisma: "DatabasePrismaAdapter", pg: "DatabaseRawAdapter" },
};

/** The suffix of a relative import. The bundler of Next.js does not resolve `.js` to a `.ts` file. */
const jsSuffix = (preset: StackPreset): string => (preset.framework === "nextjs" ? "" : ".js");

describe("PostgreSQL schema and database presets", () => {
  it("are offered only for ORMs with a strategy adapter", () => {
    expect(new Set(isolated.map((p) => p.orm))).toEqual(new Set(["prisma", "pg"]));
  });

  it.each(isolated.map(formatPresetString))("%s contains no shared-table tenant helper", (name) => {
    const preset = isolated.find((p) => formatPresetString(p) === name)!;
    for (const [file, content] of generatedFiles(preset)) {
      // The one shared-table policy of these presets: the policy of provisioned_tenants.
      const rest = file === "init.sql" ? content.replace(tenantIsolationPolicySql("provisioned_tenants"), "") : content;
      for (const helper of SHARED_TABLE_HELPERS) {
        expect(rest.includes(helper), `${file} contains ${helper}`).toBe(false);
      }
      expect(content, file).not.toMatch(/filtered by RLS|RLS polic/i);
    }
  });

  it.each(isolated.map(formatPresetString))(
    "%s routes each tenant with the strategy adapter, by the slug of a verified tenant ID",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const helper = files.get(preset.orm === "prisma" ? "src/stratum-prisma.ts" : "src/stratum-db.ts")!;
      expect(helper).toContain(ADAPTER[preset.strategy][preset.orm]);
      expect(helper).toContain("await tenantSlug(tenantId)");
      const lookup = files.get("src/stratum-tenant.ts")!;
      expect(lookup).toContain("stratum.getTenant(tenantId)");
      expect(lookup).toContain('"SELECT slug FROM provisioned_tenants WHERE tenant_id = $1"');
      expect(lookup).toContain("await withTenantContext(appPool, tenantId,");
      expect(lookup).not.toContain("getTenant(tenantId)).slug");
    },
  );

  it.each(isolated.map(formatPresetString))(
    "%s records each provisioned tenant in a table the app role can only read",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const sql = files.get("init.sql")!;
      expect(sql).toContain("CREATE TABLE provisioned_tenants (\n  tenant_id uuid PRIMARY KEY,\n  slug text NOT NULL UNIQUE,");
      expect(sql).toContain('REVOKE ALL ON provisioned_tenants FROM "app_app";\nGRANT SELECT ON provisioned_tenants TO "app_app";');
      expect(sql).toContain("ALTER TABLE provisioned_tenants ENABLE ROW LEVEL SECURITY;\nALTER TABLE provisioned_tenants FORCE ROW LEVEL SECURITY;");
      expect(sql).toContain("CREATE POLICY tenant_isolation ON provisioned_tenants");
      const script = files.get("scripts/provision-tenant.mjs")!;
      expect(script).toContain("INSERT INTO public.provisioned_tenants (tenant_id, slug) VALUES ($1, $2)");
      expect(script).toContain("WHERE tenant_id = $1 OR slug = $2");
    },
  );

  it.each(isolated.map(formatPresetString))(
    "%s provisions each tenant as the superuser, not as the app role",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const script = files.get("scripts/provision-tenant.mjs")!;
      expect(script).toContain(preset.strategy === "schema" ? "createSchema(" : "createDatabase(");
      expect(script).toContain("process.env.DATABASE_SUPERUSER_URL");
      expect(script).toContain("new pg.Client({ connectionString: superuserUrl })");
      const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
      expect(pkg.scripts["tenant:provision"]).toBe("node --env-file=.env scripts/provision-tenant.mjs");
      expect(files.get("README.md")).toContain("npm run tenant:provision -- <tenant-id>");
    },
  );

  it.each(isolated.filter((p) => p.strategy === "database").map(formatPresetString))(
    "%s gives the pool manager DATABASE_URL, so its settings such as sslmode apply to each tenant pool",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const helper = generatedFiles(preset).get(
        preset.orm === "prisma" ? "src/stratum-prisma.ts" : "src/stratum-db.ts",
      )!;
      expect(helper).toContain("baseConnectionConfig: { connectionString: process.env.DATABASE_URL },");
      expect(helper).not.toContain("new URL(process.env.DATABASE_URL");
    },
  );

  it.each(isolated.filter((p) => p.strategy === "database").map(formatPresetString))(
    "%s keeps PUBLIC from creating objects or temporary tables in each tenant database",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const script = generatedFiles(preset).get("scripts/provision-tenant.mjs")!;
      expect(script).toContain('await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");');
      expect(script).toContain('REVOKE TEMPORARY ON DATABASE "${database}" FROM PUBLIC');
    },
  );
});

describe("PostgreSQL rls presets", () => {
  it.each(rls.map(formatPresetString))("%s creates a tenant_isolation policy", (name) => {
    const preset = rls.find((p) => formatPresetString(p) === name)!;
    const all = [...generatedFiles(preset).values()].join("\n");
    if (preset.orm === "drizzle") {
      expect(all).toContain('pgPolicy("tenant_isolation"');
      expect(all).toContain("current_setting('app.current_tenant_id', true)");
    } else {
      const table = preset.orm === "prisma" ? "app.notes" : "notes";
      expect(all).toContain(`CREATE POLICY tenant_isolation ON ${table}`);
      expect(all).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(all).toContain("USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)");
    }
  });

  it.each(rls.map(formatPresetString))("%s creates Stratum's tables in a README step, with Stratum's login", (name) => {
    const preset = rls.find((p) => formatPresetString(p) === name)!;
    const files = generatedFiles(preset);
    const script = files.get("scripts/stratum-migrate.mjs")!;
    expect(script).toContain("process.env.STRATUM_ADMIN_DATABASE_URL");
    expect(script).toContain("await migrate({ pool, applyControlRole: true });");
    const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
    expect(pkg.scripts["stratum:migrate"]).toBe("node --env-file=.env scripts/stratum-migrate.mjs");
    expect(files.get("README.md")).toContain("npm run stratum:migrate");
    // The library refuses to load in production without its key material.
    expect(files.get(".env.example")).toMatch(/^STRATUM_ENCRYPTION_KEY=[0-9a-f]{64}$/m);
  });

  it.each(rls.filter((p) => p.orm === "drizzle").map(formatPresetString))(
    "%s applies each drizzle policy with its expressions and FORCE after the push",
    (name) => {
      const preset = rls.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      expect(files.get("sql/rls.sql")).toContain("ALTER TABLE app.notes FORCE ROW LEVEL SECURITY;");
      expect(files.get("sql/rls.sql")).toContain("WITH CHECK (tenant_id = NULLIF(");
      expect(files.get("drizzle.config.ts")).toContain('schemaFilter: ["app"]');
      expect(files.get("src/schema.ts")).toContain('appSchema.table(\n  "notes"');
      expect(files.get("scripts/db-push.mjs")).toContain('"node_modules/drizzle-kit/bin.cjs", "push"');
      expect(files.get("scripts/db-push.mjs")).toContain('readFileSync("sql/rls.sql"');
      const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
      expect(pkg.scripts["db:push"]).toBe("node --env-file=.env scripts/db-push.mjs");
      expect(files.get("README.md")).toContain("npm run db:push");
    },
  );

  it.each(rls.filter((p) => p.orm === "prisma").map(formatPresetString))(
    "%s pushes its tables and policies as the superuser",
    (name) => {
      const preset = rls.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      expect(files.get("scripts/db-push.mjs")).toContain("DATABASE_URL: superuserUrl");
      expect(files.get("scripts/db-push.mjs")).toContain('readFileSync("prisma/rls.sql"');
      const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
      expect(pkg.scripts["db:push"]).toBe("node --env-file=.env scripts/db-push.mjs");
      expect(files.get("README.md")).not.toContain("npx prisma db push");
    },
  );
});

describe("PostgreSQL presets that provision as the superuser", () => {
  it.each(postgres.map(formatPresetString))("%s README creates the first tenant and runs stratum doctor", (name) => {
    const preset = postgres.find((p) => formatPresetString(p) === name)!;
    const files = generatedFiles(preset);
    for (const script of ["stratum:migrate", "tenant:create -- acme", "stratum:doctor"]) {
      expect(files.get("README.md")).toContain(`npm run ${script}`);
    }
    const doctor = files.get("scripts/stratum-doctor.mjs")!;
    expect(doctor).toContain("DATABASE_ADMIN_URL: process.env.STRATUM_ADMIN_DATABASE_URL");
    // Only the doctor of a preset with tables in app gets that schema on its search path.
    const appSchema = preset.strategy === "rls" && (preset.orm === "prisma" || preset.orm === "drizzle");
    expect(doctor.includes("-c search_path=public,app")).toBe(appSchema);
    expect(files.get("README.md")!.includes("so the doctor does not check them")).toBe(preset.strategy !== "rls");
    expect(files.get("scripts/create-tenant.mjs")).toContain("createTenant({ name, slug })");
  });

  it.each(postgres.map(formatPresetString))(
    "%s gives the app role no right to create schemas or databases",
    (name) => {
      const preset = postgres.find((p) => formatPresetString(p) === name)!;
      const sql = generatedFiles(preset).get("init.sql")!;
      expect(sql).not.toMatch(/GRANT [A-Z, ]*CREATE[A-Z, ]* ON DATABASE/);
      expect(sql).not.toMatch(/\bCREATEDB\b/);
    },
  );

  it.each(isolated.map(formatPresetString))(
    "%s README says a schema or database name is fixed at provisioning and a provisioned slug is refused",
    (name) => {
      const preset = isolated.find((p) => formatPresetString(p) === name)!;
      const readme = generatedFiles(preset).get("README.md")!;
      expect(readme).toMatch(/fixed when the tenant is provisioned/);
      expect(readme).toMatch(/refuses a slug that names a provisioned/);
      expect(readme).toContain("npm run tenant:provision -- <tenant-id> [slug]");
    },
  );
});

describe("PostgreSQL rls Sequelize and Knex presets", () => {
  it.each(rls.filter((p) => p.orm === "sequelize").map(formatPresetString))(
    "%s maps its example model to its own table, not to Stratum's tenants table",
    (name) => {
      const preset = rls.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const helper = files.get("src/stratum-sequelize.ts")!;
      expect(helper).not.toContain('tableName: "tenants"');
      expect(helper).toContain('tableName: "notes"');
      expect(files.get("init.sql")).toContain("CREATE TABLE notes (");
    },
  );

  it.each(rls.filter((p) => p.orm === "knex").map(formatPresetString))(
    "%s runs migrations as the superuser and queries as the app role",
    (name) => {
      const preset = rls.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const knexfile = files.get("knexfile.ts")!;
      const defaultConfig = knexfile.slice(knexfile.indexOf("const config"), knexfile.indexOf("export default config"));
      expect(defaultConfig).toContain("connection: process.env.DATABASE_SUPERUSER_URL,");
      expect(defaultConfig).not.toContain("process.env.DATABASE_URL");
      expect(knexfile).toMatch(/export const appConfig: Knex\.Config = \{[^}]*connection: process\.env\.DATABASE_URL,/);
      expect(files.get("src/stratum-knex.ts")).toContain("createKnex(appConfig)");
    },
  );
});

describe("PostgreSQL rls Prisma presets", () => {
  const prismaRls = rls.filter((p) => p.orm === "prisma");

  it.each(prismaRls.map(formatPresetString))(
    "%s keeps its models in their own schema, so prisma db push never touches Stratum's tables in public",
    (name) => {
      const preset = prismaRls.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const schema = files.get("prisma/schema.prisma")!;
      expect(schema).toMatch(/^\s*schemas\s*=\s*\["app"\]/m);
      for (const model of schema.split(/^model /m).slice(1)) {
        expect(model).toContain('@@schema("app")');
      }
      expect(files.get("prisma/rls.sql")).toContain("CREATE POLICY tenant_isolation ON app.notes");
      expect(files.get("init.sql")).toContain("CREATE SCHEMA app;");
      expect(files.get("init.sql")).toMatch(/GRANT USAGE ON SCHEMA app TO "\w+_app";/);
    },
  );
});

const mysqlPresets = allPresets().filter((p) => p.database === "mysql" && p.strategy !== "shared");

const MYSQL_ADAPTER: Record<string, string> = {
  database: "MysqlDatabaseAdapter",
  "table-prefix": "MysqlTableAdapter",
};

describe("MySQL database and table-prefix presets", () => {
  it("are offered only for the raw driver, which the strategy adapters route", () => {
    expect(new Set(mysqlPresets.map((p) => p.orm))).toEqual(new Set(["pg"]));
    expect(new Set(mysqlPresets.map((p) => p.strategy))).toEqual(new Set(["database", "table-prefix"]));
  });

  it.each(mysqlPresets.map(formatPresetString))(
    "%s routes each tenant with the strategy adapter, by the slug of a verified tenant ID",
    (name) => {
      const preset = mysqlPresets.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const helper = files.get("src/stratum-db.ts")!;
      expect(helper).toContain(`new ${MYSQL_ADAPTER[preset.strategy]}(`);
      expect(helper).toContain("await tenantSlug(tenantId)");
      expect(files.get("src/stratum-tenant.ts")).toContain("SELECT slug FROM _stratum_tenants WHERE id = ?");
      // The tenant ID is checked before the lookup, because ascii_bin ignores trailing spaces.
      const lookup = files.get("src/stratum-tenant.ts")!;
      expect(lookup).toMatch(/WHERE id = \?", \[\s*checkedTenantId\(tenantId\),?\s*\]\)/);
      expect(lookup).toContain(`import { checkedTenantId } from "./stratum-tenant-id${jsSuffix(preset)}";`);
      expect(files.get("init.sql")).toMatch(/slug VARCHAR\(63\) NOT NULL UNIQUE/);
    },
  );

  it.each(mysqlPresets.map(formatPresetString))("%s generates no helper that leaves scoping to the caller", (name) => {
    const preset = mysqlPresets.find((p) => formatPresetString(p) === name)!;
    for (const [file, content] of generatedFiles(preset)) {
      expect(content, file).not.toContain("...params, tenantId");
      expect(content, file).not.toMatch(/scope queries by tenant_id column/i);
      expect(content, file).not.toMatch(/Connection routing directs queries/);
      expect(content, file).not.toMatch(/Tables are prefixed with the tenant identifier/);
    }
    const files = generatedFiles(preset);
    for (const file of ["src/stratum-tenant.ts", "src/stratum-db.ts"]) {
      expect(files.get(file), file).not.toMatch(/\.headers\b|\.hostname\b|\.subdomains?\b/);
    }
  });

  it.each(mysqlPresets.map(formatPresetString))(
    "%s leaves the app user only read access to _stratum_tenants, whose IDs compare byte for byte",
    (name) => {
      const preset = mysqlPresets.find((p) => formatPresetString(p) === name)!;
      const sql = generatedFiles(preset).get("init.sql")!;
      expect(sql).toContain("REVOKE IF EXISTS ALL PRIVILEGES ON `app`.* FROM 'app'@'%';");
      expect(sql).toContain("GRANT SELECT ON `app`.`_stratum_tenants` TO 'app'@'%';");
      expect(sql).not.toMatch(/GRANT (ALL|[A-Z, ]*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER))/);
      expect(sql).toContain("id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY");
      const script = generatedFiles(preset).get("scripts/provision-tenant.mjs")!;
      expect(script).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON");
      expect(script.indexOf("Invalid tenant ID")).toBeLessThan(script.indexOf("mysql.createConnection("));
    },
  );

  it.each(mysqlPresets.map(formatPresetString))("%s provisions each tenant as the admin user", (name) => {
    const preset = mysqlPresets.find((p) => formatPresetString(p) === name)!;
    const files = generatedFiles(preset);
    const script = files.get("scripts/provision-tenant.mjs")!;
    expect(script).toContain("process.env.DATABASE_SUPERUSER_URL");
    expect(script).toContain("INSERT INTO _stratum_tenants");
    expect(files.get(".env.example")).toMatch(/^DATABASE_SUPERUSER_URL=mysql:\/\/root:/m);
    const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
    expect(pkg.scripts["tenant:provision"]).toBe("node --env-file=.env scripts/provision-tenant.mjs");
    const readme = files.get("README.md")!;
    expect(readme).toContain("npm run tenant:provision -- <tenant-id> <slug>");
    expect(readme).toMatch(/fixed when the tenant is provisioned/);
    expect(readme).toMatch(/Never give a tenant a slug that another tenant had/);
  });
});

const mysqlShared = allPresets().filter((p) => p.database === "mysql" && p.strategy === "shared");

/** The generated helper file of each MySQL shared-table preset, and the @stratum-hq/mysql call it scopes queries with. */
const MYSQL_SHARED_HELPER: Record<string, { file: string; scopes: string[] }> = {
  pg: {
    file: "src/stratum-db.ts",
    scopes: [
      "const id = checkedTenantId(tenantId);",
      "adapter.scopedSelect(id, ",
      "adapter.scopedInsert(id, ",
      "adapter.scopedUpdate(id, ",
      "adapter.scopedDelete(id, ",
    ],
  },
  knex: { file: "src/stratum-knex.ts", scopes: ["withTenantScope(knex, checkedTenantId(tenantId))"] },
  sequelize: { file: "src/stratum-sequelize.ts", scopes: ["withMysqlTenantScope(sequelize, checkedTenantId(tenantId),"] },
};

/** Loads the generated src/stratum-tenant-id.ts of a preset as a module. */
async function loadTenantCheck(preset: StackPreset): Promise<{ checkedTenantId(id: unknown): string }> {
  const source = generatedFiles(preset).get("src/stratum-tenant-id.ts")!;
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
}

describe("MySQL shared-table presets", () => {
  it("are offered for the raw driver, Knex and Sequelize, each of which has a shared-table helper", () => {
    expect(new Set(mysqlShared.map((p) => p.orm))).toEqual(new Set(["pg", "knex", "sequelize"]));
  });

  it.each(mysqlShared.map(formatPresetString))("%s scopes queries with the @stratum-hq/mysql helper of its ORM", (name) => {
    const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
    const { file, scopes } = MYSQL_SHARED_HELPER[preset.orm];
    const helper = generatedFiles(preset).get(file)!;
    expect(helper).toContain('from "@stratum-hq/mysql"');
    for (const call of scopes) expect(helper).toContain(call);
    expect(helper).toContain(`from "./stratum-tenant-id${jsSuffix(preset)}"`);
  });

  it.each(mysqlShared.map(formatPresetString))("%s exports no query path that leaves the tenant out", (name) => {
    const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
    for (const [file, content] of generatedFiles(preset)) {
      expect(content, file).not.toContain("unscopedRawQuery");
      expect(content, file).not.toMatch(/export (const|\{)[^\n]*\badapter\b/);
      for (const helper of SHARED_TABLE_HELPERS) expect(content, file).not.toContain(helper);
      // A shared-table project provisions nothing and routes by no slug.
      expect(content, file).not.toMatch(/_stratum_tenants|tenantSlug|tenant:provision/);
    }
  });

  it.each(mysqlShared.map(formatPresetString))("%s takes the tenant only from the verified token", (name) => {
    const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
    const files = generatedFiles(preset);
    for (const file of ["src/stratum-tenant-id.ts", MYSQL_SHARED_HELPER[preset.orm].file]) {
      expect(files.get(file), file).not.toMatch(/\.headers\b|\.hostname\b|\.subdomains?\b|x-tenant-id/);
    }
  });

  it.each([...mysqlShared, ...mysqlPresets].map(formatPresetString))(
    "%s refuses a tenant ID that the tenant_id column could match for another tenant",
    async (name) => {
      const preset = [...mysqlShared, ...mysqlPresets].find((p) => formatPresetString(p) === name)!;
      const { checkedTenantId } = await loadTenantCheck(preset);
      expect(checkedTenantId("00000000-0000-4000-8000-00000000000a")).toBe("00000000-0000-4000-8000-00000000000a");
      // ascii_bin ignores trailing spaces, so "a " would match the rows of "a".
      for (const bad of ["", "a ", " a", "a\tb", "x".repeat(37), "caf\u00e9", undefined, 42]) {
        expect(() => checkedTenantId(bad), JSON.stringify(bad)).toThrow(/Invalid tenant ID/);
      }
    },
  );

  it.each(mysqlShared.map(formatPresetString))(
    "%s creates a shared tenant table and gives the app user only DML on the app database",
    (name) => {
      const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
      const sql = generatedFiles(preset).get("init.sql")!;
      expect(sql).toContain("tenant_id VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL");
      expect(sql).toMatch(/INDEX notes_tenant_id_idx \(tenant_id/);
      expect(sql).toContain("REVOKE IF EXISTS ALL PRIVILEGES ON `app`.* FROM 'app'@'%';");
      expect(sql).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON `app`.* TO 'app'@'%';");
      expect(sql).not.toMatch(/GRANT [^;]*\b(ALL|CREATE|DROP|ALTER|INDEX|REFERENCES|TRIGGER)\b/);
    },
  );

  // mysql2 3.26 and later log in to the local MySQL 8 server only with this option.
  it.each([...mysqlPresets, ...mysqlShared].map(formatPresetString))(
    "%s allows public key retrieval in the local URLs only",
    (name) => {
      const files = generatedFiles([...mysqlPresets, ...mysqlShared].find((p) => formatPresetString(p) === name)!);
      const env = files.get(".env.example")!;
      const urls = [...env.matchAll(/^DATABASE_(?:SUPERUSER_)?URL=(.*)$/gm)].map((m) => new URL(m[1]));
      expect(urls).toHaveLength(2);
      for (const url of urls) {
        expect(url.hostname).toBe("localhost");
        expect(url.searchParams.get("allowPublicKeyRetrieval")).toBe("true");
      }
      for (const [file, content] of files) {
        if (file !== ".env.example") expect(content, file).not.toContain("allowPublicKeyRetrieval");
      }
    },
  );

  it.each(mysqlShared.map(formatPresetString))("%s runs DDL only as the admin user", (name) => {
    const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
    const files = generatedFiles(preset);
    expect(files.get(".env.example")).toMatch(/^DATABASE_SUPERUSER_URL=mysql:\/\/root:/m);
    expect(files.get(".env.example")).toMatch(/^DATABASE_URL=mysql:\/\/app:/m);
    if (preset.orm === "knex") {
      expect(files.get("knexfile.ts")).toContain("connection: process.env.DATABASE_SUPERUSER_URL,");
      expect(files.get("src/stratum-knex.ts")).toContain("createKnex(appConfig)");
    }
  });

  it.each(mysqlShared.map(formatPresetString))("%s README states what the helper does not scope", (name) => {
    const preset = mysqlShared.find((p) => formatPresetString(p) === name)!;
    const readme = generatedFiles(preset).get("README.md")!;
    expect(readme).toMatch(/MySQL has no row-level security/);
    expect(readme).toContain("DATABASE_SUPERUSER_URL");
    if (preset.orm === "knex") {
      expect(readme).toMatch(/[Jj]oins[^.]*throw/);
      expect(readme).toContain("whereIn");
      expect(readme).toContain("knex.raw()");
    } else if (preset.orm === "sequelize") {
      expect(readme).toContain("sequelize.query()");
      expect(readme).toMatch(/`upsert\(\)`[^.]*refused/);
      expect(readme).toMatch(/junction/);
    } else {
      expect(readme).toMatch(/equality/);
      expect(readme).toContain("Not scoped: the exported `pool` itself.");
    }
    expect(readme).not.toMatch(/npm run tenant:provision/);
  });
});

describe("README of every preset", () => {
  it.each(allPresets().map(formatPresetString))("%s does not overstate database-per-tenant isolation", (name) => {
    const preset = allPresets().find((p) => formatPresetString(p) === name)!;
    expect(generatedFiles(preset).get("README.md")).not.toMatch(/Maximum isolation/i);
  });
});

const mongoPresets = allPresets().filter((p) => p.database === "mongodb");

describe("MongoDB presets", () => {
  it.each(mongoPresets.map(formatPresetString))(
    "%s routes each tenant by the slug provisioning recorded for a verified tenant ID",
    (name) => {
      const preset = mongoPresets.find((p) => formatPresetString(p) === name)!;
      const helper = generatedFiles(preset).get("src/stratum-mongoose.ts")!;
      expect(helper).toContain(".findOne({ _id: tenantId })");
      expect(helper).toContain("await tenantSlug(tenantId)");
      if (preset.strategy === "collection") {
        expect(helper).toMatch(/export async function getTenantModel<T>\([^)]*tenantId: string,?\s*\)/);
      } else {
        expect(helper).toContain("export async function getTenantConnection(tenantId: string)");
      }
      expect(helper).not.toMatch(/export (async )?function getTenant\w*(<T>)?\([^)]*tenantSlug/);
    },
  );

  it.each(mongoPresets.map(formatPresetString))(
    "%s connects as an app user that is not the root user, and provisions as the admin user",
    (name) => {
      const preset = mongoPresets.find((p) => formatPresetString(p) === name)!;
      const files = generatedFiles(preset);
      const env = files.get(".env.example")!;
      expect(env).toMatch(/^MONGODB_URI=mongodb:\/\/app_app:[^@]+@localhost:27017\/app\?authSource=app$/m);
      expect(env).toMatch(/^MONGODB_ADMIN_URI=mongodb:\/\/app:[^@]+@localhost:27017\/app\?authSource=admin$/m);
      const pkg = JSON.parse(files.get("package.json")!) as { scripts: Record<string, string> };
      expect(pkg.scripts["db:init"]).toBe("node --env-file=.env scripts/db-init.mjs");
      expect(pkg.scripts["tenant:provision"]).toBe("node --env-file=.env scripts/provision-tenant.mjs");
      const init = files.get("scripts/db-init.mjs")!;
      expect(init).toContain('{ resource: { db: routingDb, collection: "tenants" }, actions: ["find"] }');
      expect(init).toContain("process.env.MONGODB_ADMIN_URI");
      expect(init).not.toMatch(/readWrite|dbOwner|"root"|"drop/);
      const provision = files.get("scripts/provision-tenant.mjs")!;
      expect(provision).toContain("process.env.MONGODB_ADMIN_URI");
      expect(provision).toContain("is already provisioned");
    },
  );

  it.each(mongoPresets.map(formatPresetString))("%s README describes the names and setup it generates", (name) => {
    const preset = mongoPresets.find((p) => formatPresetString(p) === name)!;
    const readme = generatedFiles(preset).get("README.md")!;
    expect(readme).not.toMatch(/namespaced by tenant ID|PostgreSQL|DatabaseRawAdapter/);
    expect(readme).toContain("npm run db:init");
    expect(readme).toContain("npm run tenant:provision -- <tenant-id> <slug>");
  });
});

describe("x-tenant-slug", () => {
  it.each(allPresets().map(formatPresetString))("%s never reads x-tenant-slug for routing", (name) => {
    const preset = allPresets().find((p) => formatPresetString(p) === name)!;
    for (const [file, content] of generatedFiles(preset)) {
      if (!/\.(ts|tsx|mjs)$/.test(file)) continue;
      if (file === "src/proxy.ts") {
        // The proxy only removes the client's copy and sets the subdomain, and says it is untrusted.
        expect(content).not.toMatch(/\.get\(TENANT_SLUG_HEADER\)|\.get\("x-tenant-slug"\)/);
        expect(content).toMatch(/does not prove the caller\s*(\/\/)?\s*belongs to that tenant/);
        continue;
      }
      expect(content, file).not.toMatch(/["'`]x-tenant-slug["'`]/);
    }
  });
});
