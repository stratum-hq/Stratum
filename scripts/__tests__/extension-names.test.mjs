// Stratum 2.0 needs no PostgreSQL extension. No package, example, Docker file
// or guide can create or require ltree or uuid-ossp. This test reads each
// tracked file and finds the two names only in the places below.
//
// Add a place only when the file must name an extension, and give the reason.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAMES = /ltree|uuid[-_]ossp|uuid_generate_v4/i;
// The legacy column of 1.x tenants. Code that tells a 1.x schema from a 2.0
// schema must name it.
const COLUMN = /ancestry_ltree/g;

// `only` limits an entry: the file can contain that text and no other name.
const ALLOWED = [
  { path: /(^|\/)CHANGELOG\.md$/, reason: "changelogs record what each release did" },
  { path: /^\.changeset\//, reason: "changesets become changelogs" },
  { path: /^docs\/specs\//, reason: "the specification states the requirement" },
  { path: /^landing\/src\/content\/blog\//, reason: "a blog post is a record of its date" },
  { path: /^landing\/public\/data\//, reason: "published snapshots of third-party package data" },
  { path: /(^|\/)__tests__\//, reason: "tests" },
  { path: /^packages\/integration-tests\//, reason: "tests and fixtures of 1.x databases" },
  { path: /^packages\/lib\/src\/migrations\/100_schema_20\.sql$/, reason: "the 2.0 migration" },
  {
    path: /^packages\/lib\/src\/(migrate|preconditions|readiness|schema-1x)\.ts$/,
    reason: "preconditions and messages of migrate(), which compare a 1.x schema",
  },
  {
    path: /^packages\/lib\/src\/migration-names\.ts$/,
    reason: "migrate() knows the file names of the 1.x migrations",
    only: /024_propagate_ancestry_ltree\.sql/g,
  },
  { path: /^packages\/cli\/src\/(commands|utils)\/db\.ts$/, reason: "detects a 2.0 schema", only: COLUMN },
  { path: /^website\/src\/content\/docs\/guides\/v2-migration\.mdx$/, reason: "the migration guide" },
];

/** Return `path:line: text` for each line of `text` that names an extension where `path` cannot. */
function findings(path, text) {
  const entry = ALLOWED.find((allowed) => allowed.path.test(path));
  if (entry && !entry.only) return [];
  return text.split("\n").flatMap((line, index) => {
    const rest = entry ? line.replace(entry.only, "") : line;
    return NAMES.test(rest) ? [`${path}:${index + 1}: ${line.trim().slice(0, 120)}`] : [];
  });
}

describe("the extension names", () => {
  it("are in no tracked file outside the allowed places", () => {
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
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

  it("are found in any letter case", () => {
    expect(findings("docker/x.sql", 'CREATE EXTENSION "UUID-OSSP";\nSELECT \'a\'::LTree;')).toHaveLength(2);
  });

  it("are found beside an allowed use in a limited file", () => {
    const text = "attname = 'ancestry_ltree'\nCREATE EXTENSION ltree;";
    expect(findings("packages/cli/src/utils/db.ts", text)).toEqual([
      "packages/cli/src/utils/db.ts:2: CREATE EXTENSION ltree;",
    ]);
  });
});
