// Test one package of this workspace with one version of its peer.
//
//   npm ci && npm run build
//   node scripts/peer-matrix.mjs <package> <version>
//
// scripts/peer-rows.json holds the rows. The fields of a row:
//   package      directory below packages/
//   version      npm version spec: an exact version, a major, or "<1.0.0"
//   peers        the peer dependencies to install at that version
//   with         other packages that move together with the peers; "name@spec"
//                installs its own version spec
//   follows      dependencies of the first peer that the tests also import; the
//                script installs one release that the peer accepts
//   database     "postgres", "mysql" or "mongodb" when the tests need a server
//   skip         integration tests of the package that the row does not run
//   integration  test filter for packages/integration-tests
//   packages     other packages below packages/ whose unit tests use the peer
//
// The install uses --no-save, so package.json and the lockfile do not change.
// It changes node_modules: run `npm ci` before the next row.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const [pkg, version] = process.argv.slice(2);
const rows = JSON.parse(readFileSync(join(ROOT, "scripts/peer-rows.json"), "utf8"));
const row = rows.find((r) => r.package === pkg && r.version === version);
if (!row) throw new Error(`scripts/peer-rows.json has no row for "${pkg}" "${version}"`);

const packages = [pkg, ...(row.packages ?? [])].map((name) => `packages/${name}`);
const directories = [...packages, ...(row.integration ? ["packages/integration-tests"] : [])];

function run(command, args, directory = ".") {
  console.log(`\n$ (${directory}) ${command} ${args.join(" ")}`);
  execFileSync(command, args, { cwd: join(ROOT, directory), stdio: "inherit" });
}

/** Return the directory of the copy of `name` that Node.js resolves from `directory`. */
function installedDirectory(name, directory) {
  for (let at = join(ROOT, directory); ; at = dirname(at)) {
    const found = join(at, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return found;
    if (at === ROOT) throw new Error(`${name} is not installed for ${directory}`);
  }
}

/** Return the manifest of the copy of `name` that Node.js resolves from `directory`. */
function installedManifest(name, directory) {
  return JSON.parse(readFileSync(join(installedDirectory(name, directory), "package.json"), "utf8"));
}

/** Return the path of a directory relative to the repository root. */
function fromRoot(directory) {
  return relative(ROOT, directory);
}

/** Return the answer of `npm view` as a list. */
function view(spec, field) {
  const output = execFileSync("npm", ["view", spec, field, "--json"], { encoding: "utf8" });
  return [JSON.parse(output)].flat();
}

/** Return the newest release of `name` that the version spec accepts. */
function newest(name, spec) {
  return view(`${name}@${spec}`, "version").sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
}

const targets = new Map(
  [...row.peers, ...(row.with ?? [])].map((entry) => {
    // The "@" of a scoped name is at index 0.
    const at = entry.lastIndexOf("@");
    const [name, spec] = at > 0 ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, version];
    return [name, newest(name, spec)];
  }),
);
// When the lockfile already has the peer at its target version, npm keeps that
// copy and its dependency. A newer dependency would then be a second copy.
for (const name of row.follows ?? []) {
  const [peer] = row.peers;
  const locked = installedManifest(peer, packages[0]).version === targets.get(peer);
  targets.set(
    name,
    locked
      ? installedManifest(name, fromRoot(installedDirectory(peer, packages[0]))).version
      : newest(name, view(`${peer}@${targets.get(peer)}`, `dependencies.${name}`)[0]),
  );
}
const checked = [...new Set([...row.peers, ...(row.follows ?? [])])];

run("npm", [
  "install",
  "--no-save",
  "--no-audit",
  "--no-fund",
  ...directories.flatMap((directory) => ["-w", directory]),
  ...[...targets].map(([name, target]) => `${name}@${target}`),
]);

// npm can keep the old copy of a peer inside a workspace and put the new one at
// the root. Remove the old copy, so that the workspace resolves the new one.
for (const directory of directories) {
  for (const name of checked) {
    const own = join(ROOT, directory, "node_modules", name);
    if (existsSync(own) && installedManifest(name, directory).version !== targets.get(name)) {
      rmSync(own, { recursive: true });
    }
  }
}

// A test of the wrong copy proves nothing.
for (const directory of directories) {
  for (const name of checked) {
    const found = installedManifest(name, directory).version;
    console.log(`${directory} resolves ${name} ${found}`);
    if (found !== targets.get(name)) {
      throw new Error(`${directory} resolves ${name} ${found}, not ${targets.get(name)}`);
    }
  }
}

// Two installed packages that depend on each other must load one copy.
for (const directory of directories) {
  for (const dependent of targets.keys()) {
    const dependencies = installedManifest(dependent, directory).dependencies ?? {};
    for (const name of targets.keys()) {
      if (!(name in dependencies)) continue;
      const own = installedDirectory(name, directory);
      const other = installedDirectory(name, fromRoot(installedDirectory(dependent, directory)));
      console.log(`${directory} and ${dependent} resolve ${name} in ${own} and ${other}`);
      if (own !== other) throw new Error(`${directory} and ${dependent} load two copies of ${name}`);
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
// A row with `integration` runs that test of packages/integration-tests instead.
if (row.database && !row.integration) {
  const skip = (row.skip ?? []).flatMap((test) => ["--exclude", `**/${test}.integration.test.ts`]);
  run("npm", ["run", "test:integration", "--", ...skip], packages[0]);
}
if (row.integration) {
  run("npx", ["vitest", "run", "--config", "vitest.config.ts", row.integration], "packages/integration-tests");
}
