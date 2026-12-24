// The database jobs must run on the server versions that 2.0 targets, and their
// logs must show the version that each server reports.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function workflow(name) {
  return readFileSync(join(ROOT, ".github", "workflows", name), "utf8");
}

const integration = workflow("ci-integration.yml");
const mongoIntegration = workflow("ci-mongo-integration.yml");

/** Each image tag of one repository that the workflow starts, as a service or with `docker run`. */
function images(text, repository) {
  return [...text.matchAll(new RegExp(`(?<![\\w/-])${repository}:(\\$\\{\\{[^}]*\\}\\}[\\w.-]*|[\\w.-]+)`, "g"))].map(
    (match) => match[1],
  );
}

it("runs the PostgreSQL integration job on PostgreSQL 16, 18 and 19, each in its own job", () => {
  expect(integration).toMatch(/^ {8}postgres: \["16", "18", "19"\]$/m);
  expect(integration).toMatch(/^ {6}fail-fast: false$/m);
  // PostgreSQL 15 is for the one test that migrate() refuses it.
  expect(images(integration, "postgres")).toEqual(["${{ matrix.postgres }}-alpine", "15-alpine"]);
});

it("runs the MySQL integration job on MySQL 8.4", () => {
  expect(images(integration, "mysql")).toEqual(["8.4"]);
});

it("runs each MongoDB server of the integration jobs on MongoDB 8", () => {
  expect(images(integration, "mongo")).toEqual(["8"]);
  // The service and the replica set.
  expect(images(mongoIntegration, "mongo")).toEqual(["8", "8"]);
});

it("starts MongoDB 8 for the peer rows, in each Docker Compose file and in the generated projects", () => {
  expect(images(workflow("peer-ranges.yml"), "mongo")).toEqual(["8"]);
  for (const path of ["docker-compose.yml", "packages/create/src/generators/docker-compose.ts"]) {
    expect(images(readFileSync(join(ROOT, path), "utf8"), "mongo"), path).toEqual(["8"]);
  }
});

it("runs the integration suite of @stratum-hq/mysql against the MySQL service, in one job of the matrix", () => {
  const step = integration.split(/^ {6}- /m).find((text) => text.includes("--filter=@stratum-hq/mysql"));
  expect(step).toMatch(/^ {8}if: matrix\.postgres == '16'$/m);
  expect(step).toMatch(/^ {10}MYSQL_URL: mysql:\/\/root@localhost:3306$/m);
  expect(step).toMatch(/^ {8}run: npx turbo test:integration --filter=@stratum-hq\/mysql$/m);
  // Turbo gives a task only the variables that turbo.json names.
  const turbo = JSON.parse(readFileSync(join(ROOT, "turbo.json"), "utf8"));
  expect(turbo.tasks["test:integration"].passThroughEnv).toContain("MYSQL_URL");
});

it("prints the version that each server reports", () => {
  expect(integration).toContain("docker exec ${{ job.services.postgres.id }} psql");
  expect(integration).toContain("SHOW server_version");
  expect(integration).toContain("docker exec ${{ job.services.mysql.id }} mysql");
  expect(integration).toContain("SELECT VERSION()");
  expect(integration).toContain("docker exec ${{ job.services.mongodb.id }} mongosh --quiet --eval 'db.version()'");
  expect(mongoIntegration).toContain("docker exec ${{ job.services.mongodb.id }} mongosh --quiet --eval 'db.version()'");
  expect(mongoIntegration).toContain("docker exec mongo-rs mongosh --quiet --eval 'db.version()'");
});

it("stops each database job after 30 minutes", () => {
  expect(integration).toMatch(/^ {4}timeout-minutes: 30$/m);
  expect(mongoIntegration).toMatch(/^ {4}timeout-minutes: 30$/m);
});
