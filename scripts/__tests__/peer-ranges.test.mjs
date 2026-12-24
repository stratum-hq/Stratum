// Peer ranges accept only versions that CI tests. This test fails when a peer
// range in a package.json and the rows of the CI job no longer agree.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const rows = JSON.parse(read("scripts/peer-rows.json"));
const workflow = read(".github/workflows/peer-ranges.yml");

/**
 * The peers that CI tests at both ends, and the fields that each of their rows
 * must have: without `database` or `integration`, a row runs fewer tests.
 */
const PGLITE = { integration: "pglite-range", packages: ["lib"] };
const DRIZZLE = { database: "postgres", integration: "drizzle-rls-adapter" };
const MONGO = { database: "mongodb" };
const TESTED = [
  ["nestjs", "@nestjs/common", {}],
  ["nestjs", "@nestjs/core", {}],
  ["hono", "hono", {}],
  ["db-adapters", "drizzle-orm", DRIZZLE],
  ["db-adapters", "@electric-sql/pglite", PGLITE],
  ["mysql", "knex", { database: "mysql" }],
  ["mongodb", "mongodb", MONGO],
  ["mongodb", "mongoose", MONGO],
];

const OWN = "a package of this repository, whose range changes with the release (#696)";
const SAME = "2.0 does not change the range";

/** The peers of the published packages that CI tests at one version only. */
const UNTESTED = {
  "hono @stratum-hq/core": OWN,
  "hono @stratum-hq/sdk": OWN,
  "nestjs @stratum-hq/core": OWN,
  "nestjs @stratum-hq/sdk": OWN,
  "lib @opentelemetry/api": SAME,
  "mysql mysql2": SAME,
  "mysql sequelize": SAME,
  "mysql typeorm": SAME,
  "nestjs reflect-metadata": SAME,
  "react-ui react": SAME,
  "react-ui react-dom": SAME,
  "sdk jsonwebtoken": SAME,
  "test-utils mongodb": SAME,
  "test-utils pg": SAME,
};

/** The integration tests that import Mongoose, which the newest driver row does not run. */
const SKIPPED = ["mongoose-plugin", "scope-boundaries-mongoose", "test-utils-assertion-mongoose", "watch-deletes"];

/** Return the two row versions that a peer range needs: the lowest version and the highest major. */
function ends(range) {
  const belowOne = /^>=(0\.\d+\.\d+) <1\.0\.0$/.exec(range);
  if (belowOne) return [belowOne[1], "<1.0.0"];
  const zeroCaret = /^\^(0\.\d+)\.\d+$/.exec(range);
  if (zeroCaret) return [range.slice(1), zeroCaret[1]];
  const carets = range.split(" || ").map((part) => /^\^([1-9]\d*)\.\d+\.\d+$/.exec(part));
  if (carets.some((match) => !match)) throw new Error(`no rule for the peer range "${range}"`);
  return [carets[0][0].slice(1), carets.at(-1)[1]];
}

describe.each(TESTED)("the CI rows of %s for %s", (pkg, peer, needs) => {
  const own = rows.filter((row) => row.package === pkg && row.peers.includes(peer));

  it("are the lowest version and the highest major of the peer range", () => {
    const range = JSON.parse(read(`packages/${pkg}/package.json`)).peerDependencies[peer];
    expect(own.map((row) => row.version)).toEqual(ends(range));
  });

  it("have the fields that their tests need", () => {
    for (const { database, integration, packages } of own) {
      expect({ database, integration, packages }).toEqual(needs);
    }
  });
});

it("has no row for a peer that the list of tested peers does not name", () => {
  const listed = TESTED.map(([pkg, peer]) => `${pkg} ${peer}`);
  const used = rows.flatMap((row) => row.peers.map((peer) => `${row.package} ${peer}`));
  expect([...new Set(used)].sort()).toEqual(listed.sort());
});

it("names each peer of each published package as tested or untested", () => {
  const declared = readdirSync(join(ROOT, "packages")).flatMap((directory) => {
    const manifest = JSON.parse(read(`packages/${directory}/package.json`));
    if (manifest.private) return [];
    return Object.keys(manifest.peerDependencies ?? {}).map((peer) => `${directory} ${peer}`);
  });
  const listed = [...TESTED.map(([pkg, peer]) => `${pkg} ${peer}`), ...Object.keys(UNTESTED)];
  expect(declared.sort()).toEqual(listed.sort());
});

// A Mongoose release accepts one minor line of the driver. A row that loads both
// must install a pair that shares one copy of the driver.
it("pairs the MongoDB driver of each mongodb row with Mongoose", () => {
  const own = rows.filter((row) => row.package === "mongodb");
  expect(own.map(({ version, with: more, follows, skip }) => ({ version, with: more, follows, skip }))).toEqual([
    { version: "7.0.0", with: ["mongoose@9.0.0"] },
    // No Mongoose release accepts the newest driver, so this row loads no Mongoose.
    { version: "7", skip: SKIPPED },
    { version: "9.0.0", follows: ["mongodb"] },
    { version: "9", follows: ["mongodb"] },
  ]);
});

// A skip with a wrong name excludes nothing, and a skip of another test hides it.
it("skips only integration tests that exist and import Mongoose, and only in the listed row", () => {
  const skipping = rows.filter((row) => row.skip);
  expect(skipping.map(({ package: pkg, version }) => `${pkg} ${version}`)).toEqual(["mongodb 7"]);
  for (const { package: pkg, skip } of skipping) {
    for (const test of skip) {
      // read() throws when no such test file exists.
      const source = read(`packages/${pkg}/src/__tests__/integration/${test}.integration.test.ts`);
      expect(source, test).toMatch(/^import .* from "mongoose";$/m);
    }
  }
});

it("runs each row in the CI job, on each pull request", () => {
  expect(workflow).toMatch(/^ {2}pull_request:$/m);
  expect(workflow).toContain("scripts/peer-rows.json");
  expect(workflow).toContain("include: ${{ fromJSON(needs.rows.outputs.rows) }}");
  expect(workflow).toContain("fail-fast: false");
  expect(workflow).toContain('node scripts/peer-matrix.mjs "$PACKAGE" "$VERSION"');
  // Without the URL of a replica set, the change stream and transaction tests skip.
  expect(workflow).toMatch(/echo "MONGODB_RS_URL=mongodb:.*" >> "\$GITHUB_ENV"/);
});
