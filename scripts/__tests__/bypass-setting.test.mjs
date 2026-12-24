// Stratum 2.0 neither sets nor reads the session setting app.bypass_rls. This
// test reads each source file of the packages and finds the name only in the
// places below.
//
// Add a place only when the file must name the setting, and give the reason.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME = /bypass_rls/i;

const ALLOWED = [
  { path: /(^|\/)__tests__\//, reason: "tests" },
  { path: /^packages\/integration-tests\//, reason: "tests" },
  { path: /^packages\/db-adapters\/src\/rls\/policy-check\.ts$/, reason: "the check that refuses it in a policy" },
  { path: /^packages\/lib\/src\/migrations\/100_schema_20\.sql$/, reason: "the 2.0 migration" },
  {
    path: /^packages\/lib\/src\/(preconditions|readiness|schema-1x)\.ts$/,
    reason: "compare a 1.x schema before the 2.0 migration",
  },
  { path: /^packages\/cli\/src\/commands\/(db|doctor|help)\.ts$/, reason: "#683" },
  { path: /^packages\/cli\/src\/utils\/(db|policy-check)\.ts$/, reason: "#683" },
];

/** Return `path:line` for each line of `text` that names the setting where `path` cannot. */
function findings(path, text) {
  if (ALLOWED.some((allowed) => allowed.path.test(path))) return [];
  return text.split("\n").flatMap((line, index) => (NAME.test(line) ? [`${path}:${index + 1}`] : []));
}

describe("the setting app.bypass_rls", () => {
  it("is in no source file of a package outside the allowed places", () => {
    const files = execFileSync("git", ["ls-files", "-z", "packages/*/src/*"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((path) => {
      let text;
      try {
        text = readFileSync(join(REPO_ROOT, path), "utf8");
      } catch (err) {
        // A file that is deleted and not yet staged.
        if (err.code === "ENOENT") return [];
        throw err;
      }
      return findings(path, text);
    });
    expect(found).toEqual([]);
  });

  it("is found in a source file in any letter case", () => {
    expect(findings("packages/lib/src/pool-helpers.ts", "SET LOCAL App.Bypass_RLS = 'on'")).toEqual([
      "packages/lib/src/pool-helpers.ts:1",
    ]);
  });
});
