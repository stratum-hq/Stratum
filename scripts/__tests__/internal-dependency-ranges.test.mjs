// A published package installs its siblings from the registry, not from this
// workspace. An open range such as "*" or ">=1.0.0" lets npm keep any version a
// consumer already has, including one that lacks the API the dependent calls,
// or a future major. This test reads every package, so a sibling dependency
// added later is covered with no change here.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const PACKAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages");

/** Dependency fields that npm resolves when a consumer installs the package. */
const INSTALLED_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

const CARET_RANGE = /^\^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/;

const manifests = readdirSync(PACKAGES_DIR)
  .map((dir) => join(PACKAGES_DIR, dir, "package.json"))
  .filter((file) => existsSync(file))
  .map((file) => JSON.parse(readFileSync(file, "utf8")));

const versions = new Map(manifests.map((pkg) => [pkg.name, pkg.version]));

const siblingRanges = manifests
  .filter((pkg) => !pkg.private)
  .flatMap((pkg) =>
    INSTALLED_FIELDS.flatMap((field) =>
      Object.entries(pkg[field] ?? {})
        .filter(([name]) => versions.has(name))
        .map(([name, range]) => ({ from: pkg.name, field, name, range })),
    ),
  );

/**
 * Returns true when `version` is inside the caret range `^major.minor.patch`,
 * which can end in `-rc.N`. As in npm, a range accepts a release candidate only
 * when the range names an equal or earlier candidate of the same version.
 */
function caretAccepts(range, version) {
  const [low, lowRc] = parts(CARET_RANGE, range);
  const [cur, curRc] = parts(VERSION, version);
  const same = cur.every((n, i) => n === low[i]);
  if (curRc !== undefined) return same && lowRc !== undefined && curRc >= lowRc;
  // A caret range holds the first non-zero component fixed.
  const fixed = low[0] > 0 ? 1 : low[1] > 0 ? 2 : 3;
  for (let i = 0; i < fixed; i++) if (cur[i] !== low[i]) return false;
  for (let i = fixed; i < 3; i++) if (cur[i] !== low[i]) return cur[i] > low[i];
  return true;
}

/** Returns the three numbers, and the number of the release candidate if there is one. */
function parts(pattern, text) {
  const [, major, minor, patch, rc] = pattern.exec(text);
  return [[major, minor, patch].map(Number), rc === undefined ? undefined : Number(rc)];
}

describe("caretAccepts", () => {
  it.each([
    ["^1.2.3", "1.2.3", true],
    ["^1.2.3", "1.3.0", true],
    ["^1.2.3", "1.2.2", false],
    ["^1.2.3", "2.0.0", false],
    ["^0.2.3", "0.3.0", false],
    ["^2.0.0-rc.1", "2.0.0-rc.1", true],
    ["^2.0.0-rc.1", "2.0.0-rc.2", true],
    ["^2.0.0-rc.1", "2.0.0", true],
    ["^2.0.0-rc.2", "2.0.0-rc.1", false],
    ["^2.0.0", "2.0.0-rc.1", false],
    ["^1.9.0", "2.0.0-rc.1", false],
    ["^2.0.0-rc.1", "2.1.0-rc.1", false],
  ])("%s and %s: %s", (range, version, expected) => {
    expect(caretAccepts(range, version)).toBe(expected);
  });
});

describe("sibling @stratum-hq dependency ranges in published packages", () => {
  it("finds sibling dependencies to check", () => {
    expect(siblingRanges.length).toBeGreaterThan(0);
  });

  it.each(siblingRanges)("$from $field $name uses a caret range ($range)", ({ range }) => {
    expect(range).toMatch(CARET_RANGE);
  });

  it.each(siblingRanges)("$from $field $name $range accepts the workspace version", ({
    name,
    range,
  }) => {
    expect(CARET_RANGE.test(range) && caretAccepts(range, versions.get(name))).toBe(true);
  });
});
