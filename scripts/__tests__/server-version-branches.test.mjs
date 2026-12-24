// lib and cli must contain no branch for a server older than PostgreSQL 16, except
// the precondition of the 2.0 schema (FR-platforms-3).

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRECONDITION = "packages/lib/src/server-version.ts";
// The table of the current minor versions.
const PATCHED = "packages/cli/src/utils/patched-postgres.ts";

function sources(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.(ts|sql)$/.test(entry.name) ? [path] : [];
  });
}

const files = [...sources("packages/lib/src"), ...sources("packages/cli/src")];

/** Each line that matches `pattern`, as `file:line: text`, outside the `allowed` files. */
function matches(pattern, allowed) {
  return files
    .filter((file) => !allowed.includes(file))
    .flatMap((file) =>
      readFileSync(join(ROOT, file), "utf8")
        .split("\n")
        // 160_000 is the same number as 160000.
        .flatMap((line, i) =>
          pattern.test(line.replace(/(\d)_(?=\d)/g, "$1")) ? [`${relative(".", file)}:${i + 1}: ${line.trim()}`] : [],
        ),
    );
}

it("reads the files of both packages", () => {
  expect(files).toContain(PRECONDITION);
  expect(files).toContain(PATCHED);
  expect(files).toContain("packages/lib/src/baseline.sql");
  expect(files).toContain("packages/lib/src/migrations/100_schema_20.sql");
});

it("has no server_version_num of 16 or earlier outside the precondition and the patch table", () => {
  expect(matches(/\b(9\d{4}|1[0-6]\d{4})\b/, [PRECONDITION, PATCHED])).toEqual([]);
});

it("has no comparison of a major server version with 16 or earlier, except the one of health and doctor", () => {
  // The Next.js template compares the version of Next.js.
  const template = ["packages/cli/src/utils/nextjs-middleware-template.ts"];
  const found = [
    ...matches(/major\w*\s*(<|>)=?\s*(9|1[0-6])\b/i, template),
    ...matches(/\b(9|1[0-6])\s*(<|>)=?\s*\w*major/i, template),
  ];
  expect(found.map((match) => match.replace(/:\d+:/, ":"))).toEqual([
    "packages/cli/src/utils/server-version.ts: if (major >= 16) return null;",
  ]);
});

it("has no text about the behavior of a server before PostgreSQL 16", () => {
  expect(matches(/pg16|(before|older than|below) (PostgreSQL )?16\b|PostgreSQL 16 and later/i, [PRECONDITION])).toEqual([]);
});
