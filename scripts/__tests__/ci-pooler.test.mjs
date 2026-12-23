// The pooler tests skip themselves without PGBOUNCER_URL, so the integration
// job must start PgBouncer and set the variable. Without this, a green job can
// mean that no test went through a pooler.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...path) => readFileSync(join(ROOT, ...path), "utf8");

const integration = read(".github", "workflows", "ci-integration.yml");
const steps = integration.split(/^ {6}- /m);
const step = (name) => steps.find((text) => text.startsWith(`name: ${name}\n`));
const POOLER_URL = "postgresql://stratum_test:stratum_test@localhost:6432/stratum_test";

it("builds and starts PgBouncer before the integration tests", () => {
  const start = step("Start PgBouncer");
  expect(start).toContain("docker build -t stratum-pgbouncer packages/integration-tests/pgbouncer");
  expect(start).toContain("--network host stratum-pgbouncer");
  expect(steps.indexOf(start)).toBeLessThan(steps.indexOf(step("Run integration tests")));
});

it("sets PGBOUNCER_URL for the run of the integration suite", () => {
  expect(step("Run integration tests")).toContain(`PGBOUNCER_URL: ${POOLER_URL}\n`);
  // Turbo gives a task only the variables that turbo.json names.
  expect(JSON.parse(read("turbo.json")).tasks["test:integration"].passThroughEnv).toContain("PGBOUNCER_URL");
});

it("runs the isolation suites with PgBouncer as their database", () => {
  const through = step("Run the isolation tests through PgBouncer");
  expect(through).toContain(`DATABASE_URL: ${POOLER_URL}\n`);
  expect(through).toContain("npx vitest run --config vitest.config.ts rls-enforcement cross-tenant-isolation\n");
});

it("keeps the pooler in transaction mode with one server connection, from a pinned image", () => {
  const ini = read("packages", "integration-tests", "pgbouncer", "pgbouncer.ini");
  expect(ini).toMatch(/^pool_mode = transaction$/m);
  expect(ini).toMatch(/^default_pool_size = 1$/m);
  const dockerfile = read("packages", "integration-tests", "pgbouncer", "Dockerfile");
  expect(dockerfile).toMatch(/^FROM postgres:18-bookworm@sha256:[0-9a-f]{64}$/m);
});
