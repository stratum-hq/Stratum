import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import pg from "pg";
import { scaffoldProject } from "./helpers/create-cli.js";
import { BASE_URL, ROLE_PREFIX, dropTestRole } from "./helpers/role-model.js";

/**
 * Generates projects whose names are not plain identifiers, sets up the
 * database server as the generated docker-compose.yml does, runs the generated
 * init.sql, and logs in with each URL of the generated .env.example.
 *
 * The MySQL cases need MYSQL_URL (see create-mysql-isolation) and are skipped
 * without it. Each case drops the database and the logins it created.
 */

const MYSQL_URL = process.env.MYSQL_URL;
const LONG = `my-${"very-".repeat(15)}long-app`;
const PROJECTS = ["2024-app", "user", "stratum-control", "root", LONG];

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-create-names-"));
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function generate(project: string, preset: string) {
  const cwd = fs.mkdtempSync(path.join(tmp, "p-"));
  const dir = scaffoldProject(cwd, project, preset);
  const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
  const compose = read("docker-compose.yml");
  return {
    initSql: read("init.sql"),
    composeValue: (key: string) => compose.match(new RegExp(`${key}: (\\S+)`))![1],
    urls: [...read(".env.example").matchAll(/^\w+=((?:postgres|mysql):.*)$/gm)].map((m) => m[1]),
  };
}

/** The generated URL, on the test server. */
function onServer(url: string, server: string): string {
  const u = new URL(url);
  u.host = new URL(server).host;
  return u.toString();
}

describe("generated PostgreSQL setup", () => {
  const cases = PROJECTS.flatMap((p) => ["rls-prisma", "rls-pg", "schema-pg", "database-pg"].map((s) => [p, s] as const));

  it.each(cases)("%s with %s starts, and each login works", async (project, stack) => {
    const { initSql, composeValue, urls } = generate(project, `postgres-${stack}-none`);
    const db = composeValue("POSTGRES_DB");
    const superuser = composeValue("POSTGRES_USER");
    const control = `${ROLE_PREFIX}names_control`;
    const logins = urls.map((u) => new URL(u).username);

    const admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    const cleanup = async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${db}"`);
      for (const role of new Set([...logins, control])) await dropTestRole(admin, role);
    };
    try {
      await cleanup();
      await admin.query(`CREATE ROLE "${superuser}" WITH LOGIN SUPERUSER PASSWORD '${composeValue("POSTGRES_PASSWORD")}'`);
      await admin.query(`CREATE DATABASE "${db}" OWNER "${superuser}"`);
      const boot = new pg.Client({ connectionString: onServer(urls.find((u) => new URL(u).username === superuser)!, BASE_URL) });
      await boot.connect();
      try {
        await boot.query(initSql.replace(/\bstratum_control\b/g, control));
      } finally {
        await boot.end();
      }

      expect(urls).toHaveLength(3);
      for (const url of urls) {
        const login = new pg.Client({ connectionString: onServer(url, BASE_URL) });
        await login.connect();
        try {
          const { rows } = await login.query("SELECT current_database() AS db, current_user AS login");
          expect(rows[0]).toEqual({ db, login: new URL(url).username });
        } finally {
          await login.end();
        }
      }
    } finally {
      await cleanup();
      await admin.end();
    }
  });
});

describe.skipIf(!MYSQL_URL)("generated MySQL setup", () => {
  const cases = PROJECTS.flatMap((p) => ["shared", "table-prefix"].map((s) => [p, s] as const));

  it.each(cases)("%s with %s starts, and the app user can log in", async (project, strategy) => {
    const { initSql, composeValue, urls } = generate(project, `mysql-${strategy}-pg-none`);
    const db = composeValue("MYSQL_DATABASE");
    const user = composeValue("MYSQL_USER");
    // The MySQL image refuses root as MYSQL_USER.
    expect(user).not.toBe("root");

    const root = await mysql.createConnection({ uri: MYSQL_URL, multipleStatements: true });
    const cleanup = async () => {
      await root.query(`DROP DATABASE IF EXISTS \`${db}\``);
      await root.query("DROP USER IF EXISTS ?@'%'", [user]);
    };
    try {
      await cleanup();
      await root.query(`CREATE DATABASE \`${db}\``);
      await root.query("CREATE USER ?@'%' IDENTIFIED BY ?", [user, composeValue("MYSQL_PASSWORD")]);
      await root.query(`GRANT ALL ON \`${db.replace(/_/g, "\\_")}\`.* TO ?@'%'`, [user]);
      await root.query(`USE \`${db}\``);
      await root.query(initSql);

      const app = await mysql.createConnection({ uri: onServer(urls[0], MYSQL_URL!) });
      try {
        const [rows] = await app.query<mysql.RowDataPacket[]>("SELECT DATABASE() AS db");
        expect(rows[0].db).toBe(db);
      } finally {
        await app.end();
      }
    } finally {
      await cleanup();
      await root.end();
    }
  });
});
