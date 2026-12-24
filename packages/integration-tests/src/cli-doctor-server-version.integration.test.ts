import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/**
 * Runs the built `stratum doctor` and compares its patch level warning with
 * the version of the real server. The expected result depends on the server:
 * an unpatched release must warn, and a patched release must not.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../../cli/dist/index.js");

const BASE_URL =
  process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";

// Copied from the table "Patched PostgreSQL versions" of the readiness spec.
const PATCHED_MINOR: Record<number, number> = { 16: 16, 17: 12, 18: 7, 19: 0 };

describe("stratum doctor on the version of the real server", () => {
  it("warns about the patch level only when the server is unpatched", async () => {
    const client = new pg.Client({ connectionString: BASE_URL });
    await client.connect();
    const res = await client.query("SHOW server_version_num");
    await client.end();
    const versionNum = Number(res.rows[0].server_version_num);
    const major = Math.floor(versionNum / 10000);
    const minor = versionNum % 10000;

    const run = spawnSync(process.execPath, [CLI, "doctor", "--database-url", BASE_URL, "--admin-database-url", BASE_URL], {
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "test" },
      timeout: 30000,
    });
    // eslint-disable-next-line no-control-regex
    const out = `${run.stdout}${run.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    expect(out).toContain("Database connectivity");
    const line = out.split("\n").find((l) => l.includes("PostgreSQL patch level"));

    if (major in PATCHED_MINOR && minor < PATCHED_MINOR[major]) {
      expect(line, out).toContain("⚠");
      expect(line, out).toContain(`PostgreSQL ${major}.${minor}`);
    } else {
      expect(line, out).toBeUndefined();
    }
  });
});
