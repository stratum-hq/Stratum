// Peer ranges accept only versions that CI tests. This test fails when a peer
// range in a package.json and the rows of the CI job no longer agree.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const rows = JSON.parse(read("scripts/peer-rows.json"));
const workflow = read(".github/workflows/peer-ranges.yml");

/** The peers that CI tests at both ends. Add a peer here together with its rows. */
const TESTED = [
  ["nestjs", "@nestjs/common"],
  ["nestjs", "@nestjs/core"],
  ["hono", "hono"],
  ["db-adapters", "drizzle-orm"],
  ["mysql", "knex"],
];

/** Return the two row versions that a peer range needs: the lowest version and the highest major. */
function ends(range) {
  const belowOne = /^>=(0\.\d+\.\d+) <1\.0\.0$/.exec(range);
  if (belowOne) return [belowOne[1], "<1.0.0"];
  const carets = range.split(" || ").map((part) => /^\^([1-9]\d*)\.\d+\.\d+$/.exec(part));
  if (carets.some((match) => !match)) throw new Error(`no rule for the peer range "${range}"`);
  return [carets[0][0].slice(1), carets.at(-1)[1]];
}

describe.each(TESTED)("the CI rows of %s for %s", (pkg, peer) => {
  it("are the lowest version and the highest major of the peer range", () => {
    const range = JSON.parse(read(`packages/${pkg}/package.json`)).peerDependencies[peer];
    const versions = rows.filter((row) => row.package === pkg && row.peers.includes(peer)).map((row) => row.version);
    expect(versions).toEqual(ends(range));
  });
});

it("has no row for a peer that the list of tested peers does not name", () => {
  const listed = TESTED.map(([pkg, peer]) => `${pkg} ${peer}`);
  const used = rows.flatMap((row) => row.peers.map((peer) => `${row.package} ${peer}`));
  expect([...new Set(used)].sort()).toEqual(listed.sort());
});

it("runs each row in the CI job", () => {
  expect(workflow).toContain("scripts/peer-rows.json");
  expect(workflow).toContain("include: ${{ fromJSON(needs.rows.outputs.rows) }}");
  expect(workflow).toContain("fail-fast: false");
  expect(workflow).toContain('node scripts/peer-matrix.mjs "$PACKAGE" "$VERSION"');
});
