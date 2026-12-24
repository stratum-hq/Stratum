import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Runs the built CLI, which loads the built lib. `npm test` builds both first.
const CLI = resolve(__dirname, "../../dist/index.js");
const dir = mkdtempSync(join(tmpdir(), "stratum-cli-node-"));

function run(version: string, ...flags: string[]) {
  const preload = join(dir, `node-${version}.cjs`);
  writeFileSync(
    preload,
    `Object.defineProperty(process, "versions", { value: { ...process.versions, node: "${version}" } });`,
  );
  return spawnSync(process.execPath, [...flags, "--require", preload, CLI, "--version"], { encoding: "utf8" });
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Node.js below 22.12", () => {
  it("warns one time on stderr and keeps stdout and the exit code", () => {
    const result = run("20.11.0");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^@stratum-hq\/cli v\S+\n$/);
    expect(result.stderr.match(/STRATUM_NODE_VERSION/g)).toHaveLength(1);
  });

  it("warns also with --no-deprecation", () => {
    expect(run("20.11.0", "--no-deprecation").stderr).toContain("STRATUM_NODE_VERSION");
  });

  it("does not warn on Node.js 22.12", () => {
    expect(run("22.12.0").stderr).not.toContain("STRATUM_NODE_VERSION");
  });
});
