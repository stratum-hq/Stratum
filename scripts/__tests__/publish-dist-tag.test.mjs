// npm refuses to publish a prerelease version without --tag, and with a stable
// version `npm publish` moves the `latest` tag. These tests run the publish step
// of publish.yml with a stand-in for npm that records its arguments.

import { spawnSync } from "node:child_process";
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
  writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\necho "$(basename "$PWD") $*" >> "${dir}/calls"\n`, { mode: 0o755 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function publish(versions) {
  for (const [name, version] of Object.entries(versions)) {
    mkdirSync(join(dir, "packages", name), { recursive: true });
    writeFileSync(join(dir, "packages", name, "package.json"), JSON.stringify({ name: `@example/${name}`, version }));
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
    "rc publish --access public --tag next",
    "stable publish --access public",
  ]);
});
