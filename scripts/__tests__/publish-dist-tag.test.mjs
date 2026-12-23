// npm refuses to publish a prerelease version without --tag, and with a stable
// version `npm publish` moves the `latest` tag. These tests run the publish step
// of publish.yml with a stand-in for npm that records its arguments.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The shell script of the "Publish packages" step, which is the last step of the workflow. */
function publishScript() {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
  const script = workflow.split("- name: Publish packages")[1]?.split("run: |\n")[1];
  if (!script) throw new Error("publish step not found in publish.yml");
  return script.replace(/^ {10}/gm, "");
}

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stratum-publish-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n`, { mode: 0o755 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function publish(versions) {
  for (const [name, version] of Object.entries(versions)) {
    // The layout of an npm tarball: every file is below package/.
    mkdirSync(join(dir, "package"), { recursive: true });
    mkdirSync(join(dir, "tarballs"), { recursive: true });
    writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ name: `@example/${name}`, version }));
    execFileSync("tar", ["-czf", join(dir, "tarballs", `${name}.tgz`), "-C", dir, "package"]);
  }
  const result = spawnSync("bash", ["-e", "-c", publishScript()], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: [join(dir, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      // Nothing can reach the real registry, even if the stand-in is not found.
      npm_config_registry: "http://127.0.0.1:9",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
}

it("publishes a prerelease version with the next tag, and a stable version with the default tag", () => {
  expect(publish({ rc: "1.11.0-rc.1", stable: "1.10.6" })).toEqual([
    "publish ./tarballs/rc.tgz --ignore-scripts --access public --tag next",
    "publish ./tarballs/stable.tgz --ignore-scripts --access public",
  ]);
});

it("installs and builds nothing in the job that can publish", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
  const job = workflow.split("\n  publish:\n")[1];
  expect(job).toContain("id-token: write");
  expect(workflow.split("id-token: write")).toHaveLength(2);
  expect(job).not.toMatch(/npm (ci|run)|actions\/checkout/);
  expect(job.match(/npm install.*/g)).toEqual([expect.stringMatching(/^npm install -g npm@\d+\.\d+\.\d+ --ignore-scripts$/)]);
});
