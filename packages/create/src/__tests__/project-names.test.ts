import { describe, it, expect } from "vitest";
import { generatePresetDockerCompose } from "../generators/docker-compose.js";
import { generatePresetInitSql } from "../generators/init-sql.js";
import { generatePresetEnv } from "../preset-project.js";
import { parsePresetString, type StackPreset } from "../matrix.js";

// Each name must give a database setup that the server accepts. The integration
// tests run the generated init.sql (create-project-names.integration.test.ts).

const LONG = `my-${"very-".repeat(15)}long-app`;
const NAMES = ["my-app", "2024-app", "2024", "user", "null", "pg-tools", "public", "stratum-control", "root", "mysql", "admin", LONG];

const preset = (name: string) => parsePresetString(name) as StackPreset;

function compose(project: string, name: string): Record<string, string> {
  const content = generatePresetDockerCompose(project, preset(name));
  return Object.fromEntries([...content.matchAll(/^ {6}([A-Z_]+): (.*)$/gm)].map((m) => [m[1], m[2]]));
}

function urls(project: string, name: string): URL[] {
  const env = generatePresetEnv(project, preset(name));
  return [...env.matchAll(/^\w+=((?:postgres|mysql|mongodb):.*)$/gm)].map((m) => new URL(m[1]));
}

/** The SQL without its comments. */
function statements(project: string, name: string): string {
  return generatePresetInitSql(project, preset(name))!.replace(/^\s*--.*$/gm, "");
}

// Starts with a letter, so YAML reads no number and `stratum db roles` accepts the role.
const PLAIN = /^[a-z][a-z0-9_]*$/;

describe.each(NAMES)("project name %s", (project) => {
  it.each(["postgres-rls-knex-none", "postgres-rls-prisma-none", "postgres-schema-pg-none", "postgres-database-pg-none"])(
    "gives %s names that PostgreSQL accepts, quoted in init.sql",
    (name) => {
      const db = compose(project, name).POSTGRES_DB;
      const logins = [db, ...urls(project, name).map((u) => u.username)];
      expect(new Set(logins)).toEqual(new Set([db, `${db}_app`, `${db}_stratum`]));
      for (const login of logins) {
        expect(login).toMatch(PLAIN);
        expect(login.length).toBeLessThanOrEqual(63);
        expect(login).not.toMatch(/^pg_|^(public|none|null|stratum_control)$/);
      }
      for (const url of urls(project, name)) expect(url.pathname).toBe(`/${db}`);
      const sql = statements(project, name).replace(/'[^']*'/g, "''");
      expect(sql.replaceAll(/"[^"]*"/g, "")).not.toMatch(new RegExp(`\\b(${db}|${db}_app|${db}_stratum)\\b`));
      expect(sql).toContain(`COMMENT ON DATABASE "${db}"`);
    },
  );

  it.each(["mysql-shared-pg-none", "mysql-table-prefix-pg-none", "mysql-database-pg-none"])(
    "gives %s names that MySQL accepts, quoted in init.sql",
    (name) => {
      const { MYSQL_DATABASE: db, MYSQL_USER: user } = compose(project, name);
      expect(db).toMatch(PLAIN);
      expect(user).toMatch(PLAIN);
      expect(user.length).toBeLessThanOrEqual(32);
      expect([db, user]).not.toContain("root");
      expect([db, user]).not.toContain("mysql");
      expect(urls(project, name)[0].username).toBe(user);
      for (const url of urls(project, name)) expect(url.pathname).toBe(`/${db}`);
      expect(statements(project, name)).toContain(`ALTER DATABASE \`${db}\` CHARACTER SET`);
    },
  );

  it("gives a MongoDB preset names that MongoDB accepts", () => {
    const { MONGO_INITDB_DATABASE: db } = compose(project, "mongodb-collection-mongoose-none");
    expect(db).toMatch(PLAIN);
    expect(`${db}_routing`.length).toBeLessThanOrEqual(63);
    expect(["admin", "local", "config"]).not.toContain(db);
    for (const url of urls(project, "mongodb-collection-mongoose-none")) expect(url.pathname).toBe(`/${db}`);
  });
});

it("keeps the names of a project whose name needs no change", () => {
  expect(compose("my-app", "postgres-rls-knex-none").POSTGRES_DB).toBe("my_app");
  expect(compose("my-app", "mysql-shared-pg-none").MYSQL_USER).toBe("my_app");
});
