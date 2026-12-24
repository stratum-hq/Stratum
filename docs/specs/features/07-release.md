---
id: release
feature: Release
epic: "Epic 7: Release"
status: issued
issues: [694, 695, 696, 697, 698, 744, 762, 770]
mockups: []
---

## Purpose

Users get 2.0 with a guide, a tested upgrade and a release candidate that they can try first.

## User stories

- As an application developer, I want one guide with all steps in order.
- As the maintainer, I want evidence from a release candidate before `latest` changes.

## Functional requirements

- FR-release-1: The docs have a guide "Upgrade to 2.0".
- FR-release-2: The guide has one entry for each breaking change in this spec.
- FR-release-3: The repository contains the list of public exports of each 2.0 package.
- FR-release-4: A test fails when the exports of a package differ from this list.
- FR-release-5: 2.0.0-rc.1 is on npm under the tag `next`.
- FR-release-6: The release candidate is on npm for at least 14 days before 2.0.0.
- FR-release-7: A generated project of 1.11 upgrades to the release candidate with only the steps of the guide.
- FR-release-8: 2.0.0 is on npm under the tag `latest`.
- FR-release-9: `SECURITY.md` names the supported release lines.

## User flows

```mermaid
flowchart TD
  A["release/2.0 is complete"] --> B[Merge into main]
  B --> C[Tag v2.0.0-rc.1]
  C --> D[npm tag next]
  D --> E{Problem found in 14 days?}
  E -->|yes| F[Fix on main and tag the next candidate]
  F --> D
  E -->|no| G[Maintainer approves 2.0.0]
  G --> H[Tag v2.0.0]
  H --> I[npm tag latest]
```

1. The maintainer merges `release/2.0` into `main` when Epics 3, 4, 5 and 6 are complete.
2. The maintainer tags the release candidate. The publish workflow puts it under `next`.
3. A person or an agent upgrades a generated project with the guide.
4. A problem gives a fix and a new release candidate. The 14 days start again only when the fix changes a migration.
5. The maintainer approves 2.0.0. The release follows the release procedure of the repository.

## Screens & states

None.

## Behaviour rules

- The guide has this order: upgrade to 1.11, remove the warnings, run `stratum doctor --target 2.0`, make a backup, run the 2.0 migration, deploy 2.0.
- The guide says that the way back is the backup, and that 1.11 with `adminPool` continues to run on the migrated database.
- The guide has a table with each removed name and its replacement.
- The changelog of each package links the guide.
- The list of public exports is `scripts/public-exports.json`. `npm run exports:write` writes it.
- In the Docker setups of the repository, the CLI and the quick start, a separate login owns the application tables. The application login creates no table.
- When the login and the role of the application connection differ, `stratum doctor` and `stratum health` check both.
- Only the maintainer approves a publish run and the tag `v2.0.0`.
- The merge of `release/2.0` into `main` is a merge commit or a squash merge. It is never a force-push.

## Data touched

None.

## Interfaces

- `website/src/content/docs/guides/v2-migration.mdx`
- `scripts/public-exports.json`
- Changesets prerelease mode: <https://github.com/changesets/changesets/blob/main/docs/prereleases.md>
- The release procedure in `.claude/CLAUDE.md`, section 6

## Edge cases & failures

- A security fix for 1.11 is necessary while `main` contains 2.0: the fix goes into 2.0 only. There is no `1.x` branch (Q1 in `spec.md`).
- The publish workflow stops after some packages: run the workflow again. It skips the versions that npm has.
- The date is after 2027-03-31: change the Node.js minimum to 24 in FR-platforms-1 and in CI before 2.0.0.

## Acceptance criteria

- AC1 (FR-1, FR-2): the docs site builds with the guide. A review finds an entry for each breaking change of features 03, 04, 05 and 06.
- AC2 (FR-3, FR-4): the test fails when a test edit adds an export to `@stratum-hq/lib`.
- AC3 (FR-5, FR-6): `npm view @stratum-hq/lib dist-tags` shows the candidate under `next` and 1.11 under `latest`. The publish times of the last candidate and 2.0.0 differ by 14 days or more.
- AC4 (FR-7): a recorded run of the guide on a generated project with data ends with passing isolation tests. Each step that the guide did not contain is added to it.
- AC5 (FR-8): a new project installs `@stratum-hq/lib@latest` and gets 2.0.0. Its quick start works.
- AC6 (FR-9): `SECURITY.md` contains the 2.0 line, and says that 1.x gets no fixes.

## Out of scope

- A marketing campaign.

## Open questions

None. The maintainer decided Q1 and Q2 in `spec.md` on 2026-12-23.
