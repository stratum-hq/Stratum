import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { APP_READ_TABLES, Stratum } from "@stratum-hq/lib";
import {
  getPool,
  closePool,
  runMigrations,
  useControlPlaneLogins,
} from "./helpers/db.js";

// Runs the built control plane as a child process, as a deployment does.

const DIST = fileURLToPath(new URL("../../control-plane/dist/", import.meta.url));
const SERVER = `${DIST}index.js`;
const MIGRATE = `${DIST}db/migrate-command.js`;
const HMAC_SECRET = crypto.randomBytes(32).toString("hex");
const PASSWORD = crypto.randomBytes(12).toString("hex");

const children: ChildProcess[] = [];

interface Running {
  child: ChildProcess;
  output: () => string;
  exit: Promise<number | null>;
}

function run(program: string, env: Record<string, string | undefined>): Running {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development", JWT_SECRET: "integration-test-jwt-secret", ...env };
  for (const [name, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[name];
  const child = spawn(process.execPath, ["--no-deprecation", program], { env: childEnv });
  children.push(child);
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  return { child, output: () => output, exit };
}

/** Starts the server and returns it with its base URL. */
async function start(env: Record<string, string | undefined>): Promise<Running & { url: string }> {
  const server = run(SERVER, { PORT: "0", ...env });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const port = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(server.output())?.[1];
    if (port) return { ...server, url: `http://127.0.0.1:${port}` };
    if (server.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`the control plane did not start:\n${server.output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function stop(server: Running): Promise<void> {
  server.child.kill("SIGTERM");
  await server.exit;
}

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

describe("control-plane program without DATABASE_ADMIN_URL", () => {
  it.each([
    ["server", undefined, SERVER],
    ["server", "", SERVER],
    ["server", "  ", SERVER],
    ["migration command", undefined, MIGRATE],
    ["migration command", "", MIGRATE],
  ])("the %s exits with code 1 and one line when the variable is %j", async (_name, adminUrl, program) => {
    const running = run(program, {
      DATABASE_URL: `postgres://stratum_app:${PASSWORD}@127.0.0.1:1/stratum`,
      DATABASE_ADMIN_URL: adminUrl,
    });

    expect(await running.exit).toBe(1);
    expect(running.output()).toBe(
      "[stratum] DATABASE_ADMIN_URL is required since 2.0: the URL of a login that is a member of the control role.\n",
    );
  });
});

// The server migrates at its start, so it gets a database of its own that the
// admin login owns, as in a new deployment.
describe("control-plane program with the two logins", () => {
  const database = `stratum_it_program_${crypto.randomBytes(4).toString("hex")}`;
  const legacyKey = `sk_test_${crypto.randomBytes(32).toString("base64url")}`;
  const legacyHash = crypto.createHash("sha256").update(legacyKey).digest("hex");
  let keyId: string;
  let owner: pg.Pool;
  let restoreLogins: () => void;

  beforeAll(async () => {
    await runMigrations();
    restoreLogins = useControlPlaneLogins();
    const admin = new URL(process.env.DATABASE_ADMIN_URL!);
    const app = new URL(process.env.DATABASE_URL!);
    await getPool().query(`CREATE DATABASE "${database}" OWNER "${admin.username}"`);
    for (const url of [admin, app]) url.pathname = `/${database}`;
    process.env.DATABASE_ADMIN_URL = admin.toString();
    process.env.DATABASE_URL = app.toString();

    const migration = run(MIGRATE, {});
    if ((await migration.exit) !== 0) throw new Error(`the migration command failed:\n${migration.output()}`);

    owner = new pg.Pool({ connectionString: process.env.DATABASE_ADMIN_URL });
    await owner.query(`GRANT SELECT ON ${APP_READ_TABLES.join(", ")} TO "${app.username}"`);
    const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // Creating the key without the HMAC secret gives it a version 1 hash.
    const created = await new Stratum({ pool: appPool, adminPool: owner }).createApiKey(null, "legacy");
    await appPool.end();
    keyId = created.id;
    await owner.query("UPDATE api_keys SET key_hash = $1, hash_version = 1 WHERE id = $2", [legacyHash, keyId]);
  });

  afterAll(async () => {
    await owner?.end();
    await getPool().query(`DROP DATABASE IF EXISTS "${database}"`);
    await closePool();
    restoreLogins();
  });

  async function request(url: string, key: string): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`${url}/api/v1/tenants`, { headers: { "x-api-key": key } });
    return { status: response.status, body: await response.json() };
  }

  async function storedVersion(): Promise<number> {
    const res = await owner.query("SELECT hash_version FROM api_keys WHERE id = $1", [keyId]);
    return res.rows[0].hash_version;
  }

  const warnings = (output: string) => output.split("\n").filter((line) => line.includes("allowLegacyKeyHashes"));

  it("answers 401 to a legacy key by default, as to an unknown key, and warns one time", async () => {
    const server = await start({ STRATUM_API_KEY_HMAC_SECRET: HMAC_SECRET, STRATUM_ALLOW_LEGACY_KEY_HASHES: undefined });

    const unknown = await request(server.url, "sk_test_unknown");
    expect(unknown.status).toBe(401);
    expect(warnings(server.output())).toEqual([]);

    expect(await request(server.url, legacyKey)).toEqual(unknown);
    expect(await request(server.url, legacyKey)).toEqual(unknown);
    await stop(server);

    expect(warnings(server.output())).toHaveLength(1);
    expect(warnings(server.output())[0]).toContain("STRATUM_ALLOW_LEGACY_KEY_HASHES=true");
    for (const secret of [legacyKey, legacyKey.slice(0, 16), legacyHash, keyId]) {
      expect(server.output()).not.toContain(secret);
    }
    expect(await storedVersion()).toBe(1);
  });

  it("answers 200 to a legacy key without the HMAC secret, with the option off", async () => {
    const server = await start({ STRATUM_API_KEY_HMAC_SECRET: undefined, STRATUM_ALLOW_LEGACY_KEY_HASHES: "false" });

    expect((await request(server.url, legacyKey)).status).toBe(200);
    await stop(server);

    expect(warnings(server.output())).toEqual([]);
    expect(await storedVersion()).toBe(1);
  });

  it("answers 200 to a legacy key with the option set to true, and upgrades its hash", async () => {
    const server = await start({ STRATUM_API_KEY_HMAC_SECRET: HMAC_SECRET, STRATUM_ALLOW_LEGACY_KEY_HASHES: "true" });

    expect((await request(server.url, legacyKey)).status).toBe(200);
    await stop(server);

    expect(await storedVersion()).toBe(2);
  });
});
