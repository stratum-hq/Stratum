// Test one package of this workspace with one version of its peer.
//
//   npm ci && npm run build
//   node scripts/peer-matrix.mjs <package> <version>
//
// scripts/peer-rows.json holds the rows. The fields of a row:
//   package      directory below packages/
//   version      npm version spec: an exact version, a major, or "<1.0.0"
//   peers        the peer dependencies to install at that version
//   with         other packages that move together with the peers
//   database     "postgres" or "mysql" when the tests need a server
//   integration  test filter for packages/integration-tests
//   packages     other packages below packages/ whose unit tests use the peer
//
// The install uses --no-save, so package.json and the lockfile do not change.
// It changes node_modules: run `npm ci` before the next row.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const [pkg, version] = process.argv.slice(2);
const rows = JSON.parse(readFileSync(join(ROOT, "scripts/peer-rows.json"), "utf8"));
const row = rows.find((r) => r.package === pkg && r.version === version);
if (!row) throw new Error(`scripts/peer-rows.json has no row for "${pkg}" "${version}"`);

const packages = [pkg, ...(row.packages ?? [])].map((name) => `packages/${name}`);
const directories = [...packages, ...(row.integration ? ["packages/integration-tests"] : [])];
const installed = [...row.peers, ...(row.with ?? [])];

function run(command, args, directory = ".") {
  console.log(`\n$ (${directory}) ${command} ${args.join(" ")}`);
  execFileSync(command, args, { cwd: join(ROOT, directory), stdio: "inherit" });
}

/** Return the version that Node.js resolves for `name` from `directory`. */
function resolvedVersion(name, directory) {
  for (let at = join(ROOT, directory); ; at = dirname(at)) {
    const manifest = join(at, "node_modules", name, "package.json");
    if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, "utf8")).version;
    if (at === ROOT) throw new Error(`${name} is not installed for ${directory}`);
  }
}

/** Return the newest release of `name` that the version spec of the row accepts. */
function newest(name) {
  const output = execFileSync("npm", ["view", `${name}@${version}`, "version", "--json"], { encoding: "utf8" });
  const found = [JSON.parse(output)].flat();
  return found.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
}

const targets = new Map(installed.map((name) => [name, newest(name)]));

run("npm", [
  "install",
  "--no-save",
  "--no-audit",
  "--no-fund",
  ...directories.flatMap((directory) => ["-w", directory]),
  ...installed.map((name) => `${name}@${targets.get(name)}`),
]);

// npm can keep the old copy of a peer inside a workspace and put the new one at
// the root. Remove the old copy, so that the workspace resolves the new one.
for (const directory of directories) {
  for (const name of row.peers) {
    const own = join(ROOT, directory, "node_modules", name);
    if (existsSync(own) && resolvedVersion(name, directory) !== targets.get(name)) rmSync(own, { recursive: true });
  }
}

// A test of the wrong copy proves nothing.
for (const directory of directories) {
  for (const name of row.peers) {
    const found = resolvedVersion(name, directory);
    console.log(`${directory} resolves ${name} ${found}`);
    if (found !== targets.get(name)) {
      throw new Error(`${directory} resolves ${name} ${found}, not ${targets.get(name)}`);
    }
  }
}

for (const directory of packages) {
  const name = directory.slice("packages/".length);
  run("npm", ["run", "build"], directory);
  // Vitest transforms the sources. Plain Node.js must also load the built package.
  run("node", ["--input-type=module", "-e", `await import("@stratum-hq/${name}")`], directory);
  run("npm", ["run", "typecheck"], directory);
  run("npm", ["test"], directory);
}
if (row.database === "mysql") run("npm", ["run", "test:integration"], packages[0]);
if (row.integration) {
  run("npx", ["vitest", "run", "--config", "vitest.config.ts", row.integration], "packages/integration-tests");
}
