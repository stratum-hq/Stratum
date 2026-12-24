// The packages declare Node.js 22.12 or later, so CI runs the unit tests on
// that release and on each later major version. This test fails when ci.yml loses a version or stops running
// the tests in a job of the matrix.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");

/** Return the block of one step, from its first line to the next step. */
function step(firstLine) {
  const block = workflow.split(/^ {6}- /m).find((text) => text.startsWith(firstLine));
  if (!block) throw new Error(`step "${firstLine}" not found in ci.yml`);
  return block;
}

it("installs, builds and tests on each of Node.js 22.12.0, 24 and 26", () => {
  expect(workflow).toContain('node-version: ["22.12.0", "24", "26"]');
  expect(workflow).toContain("node-version: ${{ matrix.node-version }}");
  expect(workflow).toContain("name: Build & Test (Node.js ${{ matrix.node-version }})");
  for (const firstLine of ["run: npm ci", "name: Build packages", "name: Test"]) {
    expect(step(firstLine)).not.toMatch(/^\s*if:/m);
  }
});

it("finishes the jobs of the other versions when one version fails", () => {
  expect(workflow).toContain("fail-fast: false");
});

it("stops each job after 30 minutes", () => {
  expect(workflow).toContain("timeout-minutes: 30");
});

it("runs the secret scan, lint and typecheck on one version only", () => {
  for (const name of ["Secret scan", "Lint", "Typecheck"]) {
    expect(step(`name: ${name}`)).toContain("if: matrix.node-version == '24'");
  }
});
