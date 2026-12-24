import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type pg from "pg";

/**
 * The last published 1.x packages, for tests that start from a 1.x database or
 * run a 1.x process.
 */

const LIB_VERSION = "1.11.0";
const CLI_VERSION = "0.12.0";
const SDK_VERSION = "1.5.0";
// PGlite 0.4 and its pg_dump build, which a 1.x PGlite application has.
const PGLITE_VERSION = "0.4.6";
const PGLITE_TOOLS_VERSION = "0.3.6";

const CACHE = path.join(
  os.tmpdir(),
  `stratum-published-lib${LIB_VERSION}-cli${CLI_VERSION}-sdk${SDK_VERSION}-pglite${PGLITE_VERSION}`,
);

let installed: Promise<string> | undefined;

/**
 * Return the folder that has `@stratum-hq/lib` 1.11, `@stratum-hq/cli` 0.12,
 * `@stratum-hq/sdk` 1.5, PGlite 0.4 and `pglite-tools` in its node_modules. The
 * first call installs them there.
 *
 * The folder is outside the npm workspace, so the packages get their own
 * published dependencies and not the workspace ones. Many test processes can
 * call it at the same time: each installs into its own folder, and the first
 * one that renames it to the cache folder wins.
 *
 * @throws When npm cannot install the packages.
 */
export function installPublished1x(): Promise<string> {
  installed ??= (async () => {
    if (fs.existsSync(CACHE)) return CACHE;
    const staging = fs.mkdtempSync(`${CACHE}-`);
    try {
      fs.writeFileSync(path.join(staging, "package.json"), JSON.stringify({ private: true }));
      await promisify(execFile)(
        process.platform === "win32" ? "npm.cmd" : "npm",
        [
          "install",
          "--no-audit",
          "--no-fund",
          `@stratum-hq/lib@${LIB_VERSION}`,
          `@stratum-hq/cli@${CLI_VERSION}`,
          `@stratum-hq/sdk@${SDK_VERSION}`,
          `@electric-sql/pglite@${PGLITE_VERSION}`,
          `@electric-sql/pglite-tools@${PGLITE_TOOLS_VERSION}`,
        ],
        { cwd: staging },
      );
      fs.renameSync(staging, CACHE);
    } catch (err) {
      // Another process renamed its folder first.
      if (!fs.existsSync(CACHE)) throw err;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    return CACHE;
  })();
  return installed;
}

/** Return the published 1.11 library. */
export async function publishedLib1x(): Promise<typeof import("@stratum-hq/lib")> {
  const folder = await installPublished1x();
  return createRequire(path.join(folder, "package.json"))("@stratum-hq/lib") as typeof import("@stratum-hq/lib");
}

/** The part of the published SDK that the tests use. The workspace types no longer have deleteTenant. */
interface PublishedSdk1x {
  StratumClient: new (options: import("@stratum-hq/sdk").StratumClientOptions) => {
    deleteTenant(tenantId: string): Promise<void>;
  };
}

/** Return the published SDK of the 1.11 release. */
export async function publishedSdk1x(): Promise<PublishedSdk1x> {
  const folder = await installPublished1x();
  return createRequire(path.join(folder, "package.json"))("@stratum-hq/sdk") as PublishedSdk1x;
}

/**
 * Turn the legacy switch of `schema` off, as `stratum db lock` of 1.11 does.
 * The 2.0 migration refuses a switch that is on.
 */
export async function lockLegacySwitch(db: pg.Pool | pg.Client, schema = "public"): Promise<void> {
  await db.query(`UPDATE "${schema}".stratum_security SET legacy_guc_bypass = false`);
}

/** Return the path of the script of the published 0.12 CLI, to run with `node`. */
export async function publishedCli1x(): Promise<string> {
  const folder = await installPublished1x();
  const root = path.join(folder, "node_modules", "@stratum-hq", "cli");
  const { bin } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    bin: string | Record<string, string>;
  };
  return path.join(root, typeof bin === "string" ? bin : Object.values(bin)[0]);
}

/**
 * Run the published 0.12 CLI at `script`, which publishedCli1x() returns. The
 * database URLs come from `env` or `args` only, never from the environment of
 * the test run.
 *
 * @returns The exit code, and stdout followed by stderr.
 */
export function runCli1x(script: string, args: string[], env: Record<string, string>): { code: number | null; out: string } {
  const res = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    cwd: os.tmpdir(),
    env: { ...process.env, NO_COLOR: "1", DATABASE_URL: "", DATABASE_ADMIN_URL: "", ...env },
    timeout: 60000,
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

/**
 * Do the operator steps of 1.11 that come after its migrate(): `db roles
 * --apply` as a superuser, then `db lock` on the admin login.
 *
 * @param script - The path that publishedCli1x() returns.
 * @throws When a command exits with another code than 0.
 */
export function rolesAndLock1x(
  script: string,
  options: { superuserUrl: string; adminUrl: string; control: string; adminRole: string; appRole: string; schema?: string },
): void {
  const { superuserUrl, adminUrl, control, adminRole, appRole, schema = "public" } = options;
  const steps: [string[], Record<string, string>][] = [
    [
      ["db", "roles", "--apply", "--schema", schema, "--control-role", control, "--admin-role", adminRole, "--app-role", appRole],
      { DATABASE_URL: superuserUrl },
    ],
    [["db", "lock", "--schema", schema], { DATABASE_ADMIN_URL: adminUrl }],
  ];
  for (const [args, env] of steps) {
    const run = runCli1x(script, args, env);
    if (run.code !== 0) throw new Error(`stratum ${args.join(" ")} exited with ${run.code}:\n${run.out}`);
  }
}
