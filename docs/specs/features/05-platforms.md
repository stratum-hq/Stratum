---
id: platforms
feature: Platforms
epic: "Epic 5: Platforms"
status: built
issues: [685, 686, 687, 688, 689]
mockups: []
---

## Purpose

Some version ranges accept versions that nobody tested. Others refuse current versions. 2.0 supports what CI tests.

## User stories

- As an application developer, I want `npm install` to accept each version that works and to warn about each version that does not.
- As the maintainer, I want fewer old versions to test.

## Functional requirements

- FR-platforms-1: Each published package except `@stratum-hq/stratum` has the engine range `>=22.12.0`.
- FR-platforms-2: The Docker images and the generated projects use a supported Node.js version.
- FR-platforms-3: The code contains no branch for a server older than PostgreSQL 16, except the precondition of [2.0 schema](03-schema.md).
- FR-platforms-4: The peer ranges are the ranges in the table "Peer ranges".
- FR-platforms-5: CI tests the lowest and the highest major version of each peer range.

## User flows

```mermaid
flowchart TD
  A[npm install of 2.0] --> B{Peer versions in range?}
  B -->|no| C[npm reports the conflict]
  C --> D[Migration guide: change the peer version]
  D --> A
  B -->|yes| H[Done]
```

1. The developer installs 2.0. npm reports each peer version outside the range.
2. The migration guide has one row for each peer version that 2.0 refuses.

## Screens & states

None.

## Behaviour rules

### Peer ranges

| Package | Peer | 1.x range | 2.0 range |
|---|---|---|---|
| nestjs | `@nestjs/common`, `@nestjs/core` | `>=10.0.0` | `^11.0.0 \|\| ^12.0.0` |
| hono | `hono` | `>=4.0.0` | `^4.0.0 \|\| ^5.0.0` |
| db-adapters | `drizzle-orm` | `>=0.29.0` | `>=0.45.2 <1.0.0` |
| db-adapters | `@electric-sql/pglite` | `^0.4.2` | `^0.6.0` |
| mysql | `knex` | `>=3.0.0` | `^3.0.1` |
| mongodb | `mongodb` | `^6.0.0 \|\| ^7.0.0` | `^7.0.0` |
| mongodb | `mongoose` | `^8.0.0 \|\| ^9.0.0` | `^9.0.0` |
| hono, nestjs | `@stratum-hq/core`, `@stratum-hq/sdk` | `^1.x` | `^2.0.0` |

- For a peer below 1.0, "major version" means the first number that is not zero.
- If Drizzle 1.0.0 is on npm at the release candidate, add `^1.0.0` after the tests pass on it. Do not add a prerelease of it.
- A version in a range that fails its tests leaves the range. The pull request says why.
- Knex starts at 3.0.1, because the published package of 3.0.0 does not load.
- The ranges of `@stratum-hq/core` and `@stratum-hq/sdk` change in #696, together with the version numbers of 2.0.
- The CI job reads its rows from `scripts/peer-rows.json`. A test compares the rows with each `package.json`. It fails for a peer that no list names.
- No Mongoose release accepts the newest release of the MongoDB driver 7. The CI row for this driver version runs without Mongoose.
- The peer ranges that are not in the table do not change.
- The root override that forces the MongoDB driver 7 under Mongoose 8 goes away.

## Data touched

None.

## Interfaces

- `package.json` of each package: `engines` and `peerDependencies`.
- `Dockerfile`, `docker/`, `packages/demo`, all workflows in `.github/workflows/` (also `publish.yml`), the generators of `@stratum-hq/create` and `@stratum-hq/cli`.
- Vendor pages for the versions: NestJS <https://docs.nestjs.com/migration-guide>, Hono <https://github.com/honojs/hono/blob/main/docs/MIGRATION.md>, Drizzle <https://orm.drizzle.team/docs/v0-v1-changes>, PGlite <https://pglite.dev/docs/upgrade>.

## Edge cases & failures

- PGlite data from version 0.4 does not open in 0.6. The migration guide has tested scripts for dump and restore.
- PGlite 0.4 takes the time zone of a session from the computer. PGlite 0.6 uses UTC. The guide shows how to keep a zone.
- The server is older than PostgreSQL 16: `stratum doctor` fails, and the SQL of `stratum db roles` stops before it changes anything.

## Acceptance criteria

- AC1 (FR-1): a test reads each `package.json` and finds the range.
- AC2 (FR-2): each image and each generated Docker file starts with Node.js 22.12 or later.
- AC3 (FR-3): a search finds no other comparison with a server version below 16 in `packages/lib` and `packages/cli`.
- AC4 (FR-4, FR-5): CI has one green job or test for the lowest and the highest major version of each row in "Peer ranges".
- AC5 (FR-4): a PGlite data directory of 1.11 goes to PGlite 0.6 and to the 2.0 schema with the steps of the guide, and keeps its rows.

## Out of scope

- MongoDB driver 8 and Sequelize 7.
- An upgrade of the development tools, except where Node.js 22 needs it.

## Open questions

None.
