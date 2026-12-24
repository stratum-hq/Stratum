import { describe, it, expect, afterAll } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createPglitePool, createRestrictedPool } from "@stratum-hq/db-adapters/pglite";
import { Stratum } from "@stratum-hq/lib";

/**
 * The lowest and the highest version of the PGlite peer range of
 * @stratum-hq/db-adapters. It needs no database server, only the npm registry.
 */

// "~0.6" is the newest release of the highest version that the range accepts.
const VERSIONS = ["0.6.0", "~0.6"];

const work = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-pglite-range-"));

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

/** Install PGlite `version` in its own folder and load it from there. */
async function loadPglite(version: string): Promise<{
  PGlite: typeof import("@electric-sql/pglite").PGlite;
  installed: string;
}> {
  const folder = path.join(work, version);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ private: true }));
  await promisify(execFile)(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["install", "--no-audit", "--no-fund", `@electric-sql/pglite@${version}`],
    { cwd: folder },
  );
  const root = path.join(folder, "node_modules/@electric-sql/pglite");
  const entry = createRequire(path.join(folder, "package.json")).resolve("@electric-sql/pglite");
  const { PGlite } = (await import(pathToFileURL(entry).href)) as typeof import("@electric-sql/pglite");
  const { version: installed } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    version: string;
  };
  return { PGlite, installed };
}

it("tests the lowest version of the declared peer range", () => {
  const manifest = fileURLToPath(new URL("../../db-adapters/package.json", import.meta.url));
  const { peerDependencies } = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
    peerDependencies: Record<string, string>;
  };
  expect(peerDependencies["@electric-sql/pglite"]).toBe(`^${VERSIONS[0]}`);
});

describe.each(VERSIONS)("@stratum-hq/db-adapters/pglite on PGlite %s", (version) => {
  it("migrates, writes tenants and applies row-level security", async () => {
    const { PGlite, installed } = await loadPglite(version);
    expect(installed).toMatch(/^0\.6\./);
    const db = new PGlite();
    const adminPool = await createPglitePool(db);
    const stratum = new Stratum({ adminPool, pool: await createRestrictedPool(adminPool), autoMigrate: true });
    await stratum.initialize();

    const root = await stratum.createTenant({ name: "Root", slug: "root" });
    const child = await stratum.createTenant({ name: "Child", slug: "child", parent_id: root.id });
    await stratum.setConfig(root.id, "seats", { value: 5 });

    expect((await stratum.resolveConfig(child.id)).seats.value).toBe(5);
    const restricted = await createRestrictedPool(adminPool);
    expect((await restricted.query("SELECT * FROM config_entries")).rows).toEqual([]);
    await db.close();
  }, 300_000);
});
