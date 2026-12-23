---
id: foundation
feature: Foundation
epic: "Epic 0: Foundation"
status: built
issues: [657, 658, 659, 660, 661]
mockups: []
---

## Purpose

Before this feature, CI ran only Node.js 20 and PostgreSQL 16. This feature adds the target platforms before any code depends on them. It also adds the upgrade tests and the branch that 2.0 work needs.

The repository already has a test harness, lint, type checks, a pre-push gate, CI workflows and a release workflow. This feature does not change them, except as described here.

## User stories

- As the maintainer, I want CI on each supported version, so that a support claim has evidence.
- As the maintainer, I want to release 1.x fixes during the 2.0 work, so that users do not wait.
- As a database operator, I want the upgrade tested from real 1.x schemas, so that my data is safe.

## Functional requirements

- FR-foundation-1: The unit test job runs on Node.js 20, 22, 24 and 26.
- FR-foundation-2: The PostgreSQL integration job runs on PostgreSQL 16, 18 and 19.
- FR-foundation-3: The MySQL integration job runs on MySQL 8.4.
- FR-foundation-4: The MongoDB integration jobs run on MongoDB 8.
- FR-foundation-5: The repository contains one stored database for each starting point in the table "Starting points".
- FR-foundation-6: An upgrade test restores each stored database, runs `migrate()` of the current code, and compares the result with a new database.
- FR-foundation-7: CI runs on each pull request into the branch `release/2.0`.
- FR-foundation-8: A tag with a prerelease version publishes its packages under the npm tag `next`.
- FR-foundation-9: A tag with a prerelease version does not change the npm tag `latest`.

## User flows

```mermaid
flowchart TD
  A[Pull request] --> B{Base branch}
  B -->|main| C[1.x checks]
  B -->|release/2.0| D[2.0 checks and upgrade tests]
  C --> E{Checks green?}
  D --> E
  E -->|yes| F[Squash merge]
  E -->|no| G[Fix in the same pull request]
  F -->|main| H[1.x release from a tag on main]
  F -->|release/2.0| I[Stays on release/2.0 until the release candidate]
```

1. A contributor opens a pull request into `main` for 1.x work, or into `release/2.0` for 2.0 work.
2. CI runs the checks of the base branch.
3. The maintainer merges the pull request when the checks are green.
4. A merge into `main` can go into the next 1.x release.
5. A merge into `release/2.0` stays there until the release candidate.

## Screens & states

None.

## Behaviour rules

### Starting points

| Release of `@stratum-hq/lib` (last patch) | Schema |
|---|---|
| 1.0 | Last migration 019 |
| 1.2 | Last migration 021. 1.1 has the same schema. |
| 1.3 | Last migration 027 |
| 1.4 | Last migration 028 |
| 1.6 | Last migration 030. 1.5 has the same schema. |
| 1.7 | Last migration 031. The last schema without the control role. |
| 1.10.1 | Last migration 033. 1.8 and 1.9 have the same schema. |
| 1.10.2 | Last migration 034 |

- A stored database is a `pg_dump` file in plain SQL. It contains a tree of three levels, and at least one row in each Stratum table that the version has.
- A stored database contains no real data.
- One stored database also has the old name `002_sort_order.sql` in `_migrations`, as early deployments have. Migration 016 keeps this row.
- On `release/2.0`, the upgrade test follows the path through 1.11 in [2.0 schema](03-schema.md).
- The versions are versions of the package `@stratum-hq/lib`, not repository tags.
- A script in the repository creates each stored database from the packages on npm. [2.0 schema](03-schema.md) adds the 1.11 database after 1.11.0 is on npm.
- The comparison in FR-foundation-6 covers columns, types, defaults, constraints, indexes, policies, functions, triggers and grants. It ignores the order of columns.
- Node.js 20 stays in the matrix of `main`. `release/2.0` removes it.
- `main` merges into `release/2.0` with a merge commit after each 1.x release. Nobody rewrites the history of `release/2.0`.

## Data touched

None in production. The upgrade tests use temporary databases.

## Interfaces

- `.github/workflows/ci.yml`, `ci-integration.yml`, `ci-mongo-integration.yml`
- `.github/workflows/publish.yml` and `scripts/release-guard.sh`. The npm tag `next` for a prerelease is the subject of [#640](https://github.com/stratum-hq/Stratum/issues/640). If #640 is done, verify FR-foundation-8 and FR-foundation-9 and change nothing.
- npm distribution tags: <https://docs.npmjs.com/cli/commands/npm-dist-tag>
- Node.js release schedule: <https://github.com/nodejs/release#release-schedule>
- PostgreSQL versions: <https://www.postgresql.org/support/versioning/>

## Edge cases & failures

- A development tool that does not run on Node.js 20 must not break the Node.js 20 job. The job builds with a newer version and runs the tests with 20.
- PostgreSQL 19 reports a new error or warning: fix the cause in 1.x. Do not remove the version from the matrix.
- The CI time increases. The jobs of the matrix run in parallel. No job is longer than 30 minutes.

## Acceptance criteria

- AC1 (FR-1): the checks of a pull request show one unit test job for each of Node.js 20, 22, 24 and 26, and all are green.
- AC2 (FR-2, FR-3, FR-4): the logs of the integration jobs print server versions 16, 18 and 19 for PostgreSQL, 8.4 for MySQL and 8 for MongoDB.
- AC3 (FR-5, FR-6): the upgrade test passes for each starting point on `main`. It fails when a test edit removes one index from a migration.
- AC4 (FR-7): a draft pull request into `release/2.0` starts the CI jobs.
- AC5 (FR-8, FR-9): the test of the publish step shows `--tag next` for `v2.0.0-rc.1` and no such option for `v1.11.0`.

## Out of scope

- A `1.x` release branch. See Q1 in `spec.md`.
- Windows and macOS jobs.

## Open questions

None.
