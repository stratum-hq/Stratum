import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { BASE_URL, ROLE_PREFIX, dropTestRole, scratchDatabase, urlFor } from "./helpers/role-model.js";
import { useWorkspaceStratumPackages } from "./helpers/workspace-tarballs.js";

/**
 * Runs the quick start of the docs as a reader does: the SQL of its
 * compose.yaml on a new database, then its program in an empty folder with
 * the packed workspace packages. The second run proves that the program can
 * run again.
 *
 * Roles are cluster-wide, so the three roles get the test prefix.
 */

const GUIDE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../website/src/content/docs/getting-started/quick-start.mdx",
);
const DB_NAME = scratchDatabase("quickstart");
const ROLES = {
  stratum_control: `${ROLE_PREFIX}qs_control`,
  stratum_admin: `${ROLE_PREFIX}qs_admin`,
  stratum_app: `${ROLE_PREFIX}qs_app`,
};

let tmp: string;
let superuser: pg.Client;

/** The content of the code block of the guide that has this title. */
function block(title: string): string {
  const guide = fs.readFileSync(GUIDE, "utf8");
  const match = guide.match(new RegExp(`^\`\`\`\\w+ title="${title}"\\n([\\s\\S]*?)^\`\`\`$`, "m"));
  if (!match) throw new Error(`the quick start has no code block with the title ${title}`);
  return match[1];
}

/** A compose file without the comment lines above its first key. */
const withoutHeader = (compose: string): string => compose.replace(/^(#.*\n)+/, "");

function run(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const res = spawnSync(command, args, { cwd: tmp, env, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`${command} failed (${res.status})\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-quickstart-"));
  superuser = new pg.Client({ connectionString: BASE_URL });
  await superuser.connect();
  await superuser.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
  for (const role of Object.values(ROLES)) await dropTestRole(superuser, role);
  await superuser.query(`CREATE DATABASE "${DB_NAME}"`);
  await superuser.query(`ALTER DATABASE "${DB_NAME}" SET stratum.control_role = '${ROLES.stratum_control}'`);
});

afterAll(async () => {
  await superuser?.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
  if (superuser) for (const role of Object.values(ROLES)) await dropTestRole(superuser, role);
  await superuser?.end();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe("quick start of the docs", () => {
  it("has the compose.yaml of the examples", () => {
    const examples = fs.readFileSync(path.resolve(path.dirname(GUIDE), "../../../../../examples/compose.yaml"), "utf8");
    expect(withoutHeader(examples)).toBe(block("compose.yaml"));
  });

  it("runs as written, two times, with the two logins of its compose.yaml", async () => {
    // The SQL is the indented text below `content: |`.
    const [, content] = block("compose.yaml").split(/^ {4}content: \|\n/m);
    let sql = content.replace(/^ {6}/gm, "");
    for (const [name, renamed] of Object.entries(ROLES)) sql = sql.replace(new RegExp(`\\b${name}\\b`, "g"), renamed);

    const setup = new pg.Client({ connectionString: urlFor({ database: DB_NAME }) });
    await setup.connect();
    try {
      // The superuser of compose.yaml is postgres. Here it is the superuser of this run.
      const superuser = (await setup.query("SELECT current_user AS me")).rows[0].me as string;
      await setup.query(sql.replace(/FOR ROLE postgres\b/g, `FOR ROLE "${superuser}"`));
    } finally {
      await setup.end();
    }

    fs.writeFileSync(path.join(tmp, "quickstart.mjs"), block("quickstart.mjs"));
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({ dependencies: { "@stratum-hq/lib": "*", pg: "^8" } }),
    );
    useWorkspaceStratumPackages(tmp, tmp);
    run("npm", ["install", "--no-audit", "--no-fund"], process.env);

    const env = {
      ...process.env,
      DATABASE_ADMIN_URL: urlFor({ user: ROLES.stratum_admin, password: "admin_dev", database: DB_NAME }),
      DATABASE_URL: urlFor({ user: ROLES.stratum_app, password: "app_dev", database: DB_NAME }),
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      const output = run(process.execPath, ["quickstart.mjs"], env);
      expect(output.trim().split("\n").at(-1), `run ${attempt}`).toBe("500");
    }

    // The application login creates no table. cli-scaffold-docker checks what it can do.
    const app = new pg.Client({ connectionString: env.DATABASE_URL });
    await app.connect();
    try {
      await expect(app.query("CREATE TABLE projects (id int)")).rejects.toThrow("permission denied");
    } finally {
      await app.end();
    }
  }, 180_000);
});
