// Creates the stored 1.x databases in fixtures/upgrade, one for each entry of
// fixtures/upgrade/starting-points.json.
//
//   node packages/integration-tests/scripts/create-upgrade-fixtures.mjs
//
// It needs Docker, npm and the network. For each entry it installs the
// published @stratum-hq/lib into a temporary directory, runs its migrate() on
// an empty PostgreSQL 16 database, inserts invented rows and dumps the result.
// It starts its own server and removes it at the end.
//
// FIXTURE_CONTAINER sets the name of the server container (default
// stratum-upgrade-fixtures). FIXTURE_PORT sets its host port (default: a free
// port). One run replaces every stored database.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/upgrade");
const IMAGE = "postgres:16";
const CONTAINER = process.env.FIXTURE_CONTAINER || "stratum-upgrade-fixtures";
// The one time of every row, so that a second run writes the same files.
const TIME = "2026-01-01 00:00:00+00";

const ROOT = "10000000-0000-4000-8000-000000000001";
const MIDDLE = "10000000-0000-4000-8000-000000000002";
const LEAF = "10000000-0000-4000-8000-000000000003";
const REGION = "20000000-0000-4000-8000-000000000001";
const ROLE = "30000000-0000-4000-8000-000000000001";
const WEBHOOK = "40000000-0000-4000-8000-000000000001";
const EVENT = "40000000-0000-4000-8000-000000000002";
const id = (n) => `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// SQL, not the public functions of the releases: those choose their own ids
// and times. Every release since 1.0.0 has these columns.
const ROWS = `
INSERT INTO regions (id, display_name, slug, is_primary, created_at, updated_at)
  VALUES ('${REGION}', 'Example Region', 'example_region', true, '${TIME}', '${TIME}');

INSERT INTO tenants (id, parent_id, ancestry_path, depth, name, slug, region_id, created_at, updated_at) VALUES
  ('${ROOT}', NULL, '/', 0, 'Example Root', 'example_root', '${REGION}', '${TIME}', '${TIME}'),
  ('${MIDDLE}', '${ROOT}', '/${ROOT}', 1, 'Example Middle', 'example_middle', '${REGION}', '${TIME}', '${TIME}'),
  ('${LEAF}', '${MIDDLE}', '/${ROOT}/${MIDDLE}', 2, 'Example Leaf', 'example_leaf', '${REGION}', '${TIME}', '${TIME}');

INSERT INTO config_entries (id, tenant_id, key, value, source_tenant_id, locked, created_at, updated_at)
  VALUES ('${id(1)}', '${ROOT}', 'example.limit', '10', '${ROOT}', true, '${TIME}', '${TIME}');

INSERT INTO permission_policies (id, tenant_id, key, value, mode, revocation_mode, source_tenant_id, created_at, updated_at)
  VALUES ('${id(2)}', '${ROOT}', 'example.read', 'true', 'INHERITED', 'CASCADE', '${ROOT}', '${TIME}', '${TIME}');

INSERT INTO abac_policies (id, tenant_id, name, resource_type, action, effect, mode, source_tenant_id, created_at, updated_at)
  VALUES ('${id(3)}', '${ROOT}', 'Example policy', 'document', 'read', 'allow', 'INHERITED', '${ROOT}', '${TIME}', '${TIME}');

INSERT INTO roles (id, name, description, scopes, tenant_id, created_at, updated_at)
  VALUES ('${ROLE}', 'example_reader', 'Example role', ARRAY['read'], '${MIDDLE}', '${TIME}', '${TIME}');

INSERT INTO principal_roles (principal_type, principal_id, role_id, assigned_at)
  VALUES ('user', 'example-user', '${ROLE}', '${TIME}');

INSERT INTO api_keys (id, tenant_id, key_hash, key_prefix, name, scopes, role_id, created_at)
  VALUES ('${id(4)}', '${MIDDLE}', 'invented-key-hash', 'invented', 'Example key', ARRAY['read'], '${ROLE}', '${TIME}');

INSERT INTO webhooks (id, tenant_id, url, secret_hash, events, created_at, updated_at)
  VALUES ('${WEBHOOK}', '${ROOT}', 'https://example.com/hook', 'invented-webhook-value', ARRAY['tenant.created'], '${TIME}', '${TIME}');

INSERT INTO webhook_events (id, type, tenant_id, data, created_at)
  VALUES ('${EVENT}', 'tenant.created', '${ROOT}', '{"example": true}', '${TIME}');

INSERT INTO webhook_deliveries (id, webhook_id, event_id, status, attempts, created_at, completed_at)
  VALUES ('${id(5)}', '${WEBHOOK}', '${EVENT}', 'success', 1, '${TIME}', '${TIME}');

INSERT INTO audit_logs (id, actor_id, actor_type, action, resource_type, resource_id, tenant_id, created_at)
  VALUES ('${id(6)}', 'example-actor', 'system', 'tenant.created', 'tenant', '${ROOT}', '${ROOT}', '${TIME}');

INSERT INTO consent_records (id, tenant_id, subject_id, purpose, granted_at, created_at, updated_at)
  VALUES ('${id(7)}', '${LEAF}', 'example-subject', 'example-purpose', '${TIME}', '${TIME}', '${TIME}');
`;

const USAGE_ROW = `INSERT INTO usage_events (id, tenant_id, metric, quantity, occurred_at, recorded_at)
  VALUES ('${id(8)}', '${LEAF}', 'example.requests', 5, '${TIME}', '${TIME}')`;

const DOMAIN_ROW = `INSERT INTO tenant_domains (id, tenant_id, domain, verified_at, created_at)
  VALUES ('${id(9)}', '${LEAF}', 'example.com', '${TIME}', '${TIME}')`;

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

async function startServer() {
  const port = process.env.FIXTURE_PORT ?? "";
  // Trust authentication, so no password appears here. The port is bound to
  // the loopback address only.
  docker(
    "run", "-d", "--name", CONTAINER,
    "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
    "-p", `127.0.0.1:${port}:5432`,
    IMAGE,
  );
  const hostPort = docker("port", CONTAINER, "5432/tcp").split("\n")[0].split(":").pop().trim();
  return `postgresql://postgres@127.0.0.1:${hostPort}`;
}

/** The image restarts the server once, so wait for a TCP connection. */
async function waitForServer(pg, baseUrl) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const client = new pg.Client({ connectionString: `${baseUrl}/postgres` });
    try {
      await client.connect();
      await client.end();
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error("the PostgreSQL server did not start");
}

function installRelease(workDir, version) {
  const dir = path.join(workDir, version);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--silent", `@stratum-hq/lib@${version}`],
      { cwd: dir, stdio: "inherit" },
    );
  }
  const load = createRequire(path.join(dir, "package.json"));
  return { lib: load("@stratum-hq/lib"), pg: load("pg") };
}

async function seed(release, pool, point) {
  if (point.oldMigrationName) {
    // An early deployment recorded this name before migration 016 existed.
    // The table has the shape that the release creates.
    await pool.query(`CREATE TABLE _migrations (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await pool.query("INSERT INTO _migrations (name) VALUES ($1)", [point.oldMigrationName]);
  }
  await release.lib.migrate({ pool });

  const last = await pool.query("SELECT name FROM _migrations ORDER BY id DESC LIMIT 1");
  if (last.rows[0].name !== point.lastMigration) {
    throw new Error(`${point.name}: the release ends at ${last.rows[0].name}, not at ${point.lastMigration}`);
  }
  await pool.query("UPDATE _migrations SET applied_at = $1", [TIME]);

  await pool.query(ROWS);
  const has = async (table) => (await pool.query("SELECT to_regclass($1) AS t", [table])).rows[0].t !== null;
  if (await has("usage_events")) await pool.query(USAGE_ROW);
  if (await has("tenant_domains")) await pool.query(DOMAIN_ROW);
  if (await has("stratum_security")) await pool.query("UPDATE stratum_security SET updated_at = $1", [TIME]);

  // The release must read the tree that the SQL above wrote.
  const tree = await new release.lib.Stratum({ pool }).getDescendants(ROOT);
  if (tree.length !== 2) throw new Error(`${point.name}: the release reads ${tree.length} descendants, not 2`);
}

function dump(database, point) {
  // --inserts and no psql commands: the tests restore the file with `pg`.
  // Without the lines that name the server's superuser as owner, the restoring
  // role owns those objects. The other owners and the grants stay.
  const body = docker("exec", CONTAINER, "pg_dump", "-U", "postgres", "--inserts", database)
    .split("\n")
    .filter((line) => !line.startsWith("\\") && !/^ALTER .* OWNER TO postgres;$/.test(line))
    .join("\n")
    // pg_dump empties the search path. Before migration 034, one trigger
    // compares two ltree values, and PostgreSQL finds that operator only
    // through the search path. All names in the dump carry their schema.
    .replace("SELECT pg_catalog.set_config('search_path', '', false);", "SET search_path = public;")
    .trimEnd();
  const header = [
    `-- Stored database: @stratum-hq/lib ${point.libVersion}, last migration ${point.lastMigration}.`,
    ...(point.oldMigrationName ? [`-- _migrations also holds the old name ${point.oldMigrationName}.`] : []),
    "-- All data is invented. Do not edit: scripts/create-upgrade-fixtures.mjs writes this file.",
    "-- Restore into an empty database, with restoreStoredDatabase() or psql.",
    ...(point.controlRole ? [`-- The server must have the role ${point.controlRole}, and a superuser must restore.`] : []),
  ];
  return `${header.join("\n")}\n\n${body}\n`;
}

async function main() {
  const points = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "starting-points.json"), "utf8"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-upgrade-"));
  let started = false;
  try {
    const baseUrl = await startServer();
    started = true;
    await waitForServer(installRelease(workDir, points[0].libVersion).pg, baseUrl);

    for (const [index, point] of points.entries()) {
      const release = installRelease(workDir, point.libVersion);
      const database = `fixture_${index}`;
      docker("exec", CONTAINER, "createdb", "-U", "postgres", database);
      const pool = new release.pg.Pool({ connectionString: `${baseUrl}/${database}` });
      try {
        await seed(release, pool, point);
      } finally {
        await pool.end();
      }
      fs.writeFileSync(path.join(FIXTURE_DIR, `${point.name}.sql`), dump(database, point));
      console.log(`wrote ${point.name}.sql`);
    }
  } finally {
    if (started) docker("rm", "-f", "-v", CONTAINER);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
