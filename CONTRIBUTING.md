# Contributing to Stratum

Thanks for your interest in contributing! This guide covers everything you need to get started.

## Setting Up the Dev Environment

**Prerequisites:** Node.js 22.12+, PostgreSQL 16+, Docker (optional but recommended)

```bash
# Clone and install dependencies
git clone https://github.com/stratum-hq/stratum.git
cd stratum
npm install

# Start the database (Docker recommended)
docker compose up db -d

# Build all packages
npm run build
```

## Running Tests

```bash
# Run all tests
npm test

# Run tests for a specific package
cd packages/core
npm test
```

Tests use [Vitest](https://vitest.dev/). Integration tests in `packages/integration-tests` require a running database.

### Integration tests

`npm test` runs no integration suite. To run them against real PostgreSQL, MongoDB, and
MySQL, start the `test` profile's databases and build the packages first:

```bash
docker compose --profile test up -d test-db mongodb mysql
npm run build
cd packages/integration-tests
DATABASE_URL=postgresql://stratum_test:stratum_test@localhost:5433/stratum_test \
MONGODB_URL=mongodb://localhost:27017 \
MYSQL_URL=mysql://root@localhost:3306 \
  npx vitest run
```

The MongoDB and MySQL suites skip when `MONGODB_URL` or `MYSQL_URL` is unset, so
`DATABASE_URL` alone runs the PostgreSQL suites.

The pooler tests skip when `PGBOUNCER_URL` is unset. To run them, start PgBouncer in front
of `test-db`, from the repository root:

```bash
docker build -t stratum-pgbouncer packages/integration-tests/pgbouncer
docker run -d --name stratum-pgbouncer -p 6432:6432 \
  -e UPSTREAM_HOST=host.docker.internal stratum-pgbouncer
```

Then add
`PGBOUNCER_URL=postgresql://stratum_test:stratum_test@localhost:6432/stratum_test` to the
command above. On Linux, use `--network host` in place of `-p` and `-e`.

## The Verification Gate

`npm run verify` runs four of the five checks CI runs, in order. CI also
runs a secret scan, which `verify` does not include; run `npm run lint:secrets`
for it.

```bash
npm run verify   # lint, then typecheck, then test, then build
```

It stops at the first failure and exits non-zero. The order is deliberate:
lint needs no build and finishes in a couple of seconds, so the cheapest and
most common failures surface first. Repeat runs are near instant because Turbo
caches them.

`npm install` points `core.hooksPath` at `.githooks/`, which installs a
**pre-push hook** that scans the pushed commits for secrets, then runs
`npm run verify`, and blocks the push if either fails.
This happens automatically on a fresh clone, so there is no setup step.

If you need to push despite a failure, for example when the failure is
unrelated to your change or your environment is misbehaving:

```bash
git push --no-verify
```

CI still runs on the pull request, so bypassing the hook defers verification
rather than skipping it.

## Making Changes

1. **Fork** the repo and create a branch from `main`:
   ```bash
   git checkout -b feat/my-feature
   ```
2. Make your changes and run `npm run verify` until it passes.
3. Push your branch and open a **Pull Request** against `main`.
4. Fill out the PR description and link any related issues.

PRs should be focused: one feature or fix per PR. Keep commits clean and descriptive.

## Forbidden Actions

A few actions cause real, externally visible damage, so they are enforced by git
hooks rather than by convention. `npm install` points `core.hooksPath` at
`.githooks/`, so a fresh clone is protected with no setup step. The logic lives in
`.githooks/forbidden-actions.sh` and you can run it directly to see what it does.

| Action | Blocked by | Escape hatch |
|---|---|---|
| Pushing any git tag | `pre-push` | `STRATUM_RELEASE_TAG=<tag>` |
| Pushing to `main` | `pre-push` | `STRATUM_ALLOW_MAIN_PUSH=1` |
| Force-pushing or deleting `main` | `pre-push` | `STRATUM_ALLOW_MAIN_FORCE_PUSH=1` |
| Committing on `main` | `pre-commit` | `STRATUM_ALLOW_MAIN_COMMIT=1` |

Each variable unlocks exactly one thing for exactly one command. `STRATUM_RELEASE_TAG`
in particular names the single tag you mean, so a `git push --tags` that also carries
stale tags still stops.

`git push --no-verify` makes git skip the pre-push hook entirely, guards included. It
is the bypass for verification failures, not for these guards. Tags are the reason the
release guard below exists.

### Why tags are the dangerous one

`.github/workflows/publish.yml` triggers on `push: tags: ["v*"]` and publishes every
non-private package under `packages/` to npm using OIDC trusted publishing. There is no
token to be missing and no manual approval step. One stray `git push --tags` ships a
real public release, and npm releases cannot be cleanly unpublished.

The pre-push guard sees every route a tag can take to a remote, because git hands the
hook the ref updates themselves:

```bash
git push --tags
git push --follow-tags
git push origin v1.2.3
git push origin refs/tags/v1.2.3
```

### Cutting a release

Releasing is a human decision. It takes two deliberate steps, and both are checked.

```bash
# 1. Annotate the tag on a commit that is already on main.
git tag -a v1.2.3 -m "Release v1.2.3"

# 2. Name the tag you mean when you push it.
STRATUM_RELEASE_TAG=v1.2.3 git push origin refs/tags/v1.2.3
```

`scripts/release-guard.sh` then runs as the first job of the publish workflow and
refuses to publish unless the tag is named `vMAJOR.MINOR.PATCH`, is annotated rather
than lightweight, and points at a commit already reachable from `main`. It runs server
side, so it applies however the tag arrived, including from a fork, from the GitHub
release UI, or from a push that used `--no-verify`.

Maintainers should also add a GitHub tag protection ruleset for `v*` and a required
reviewer on a `publish` environment. Those close the same hole from the server side and
cannot be bypassed locally at all.

## Code Style

- **Language:** TypeScript throughout. Avoid `any` where possible.
- **Tests:** Vitest for unit and integration tests. New features should include tests.
- **Formatting:** The project uses consistent formatting; run `npm run verify` to catch lint and type errors before submitting.
- **Commits:** Use conventional commit messages (`feat:`, `fix:`, `chore:`, etc.).

## Monorepo Structure

This is an [npm workspaces](https://docs.npmjs.com/cli/v10/using-npm/workspaces) + [Turbo](https://turbo.build/) monorepo with 16 packages:

| Package | Description |
|---|---|
| `packages/core` | Shared types, Zod schemas, error classes |
| `packages/lib` | Direct library: tenants, config, permissions, ABAC, audit, GDPR |
| `packages/control-plane` | Fastify v5 REST API with auth, scopes, rate limiting |
| `packages/sdk` | HTTP client with LRU cache, Express/Fastify middleware |
| `packages/db-adapters` | PostgreSQL adapters: raw pg, Prisma, Sequelize, Drizzle, RLS, schema/DB isolation |
| `packages/mongodb` | MongoDB tenant isolation: shared collection, collection-per-tenant, database-per-tenant |
| `packages/mysql` | MySQL tenant isolation: shared table, table-per-tenant, database-per-tenant, TypeORM/Knex/Sequelize |
| `packages/nestjs` | NestJS integration: guard, `@Tenant()` decorator, DI module |
| `packages/hono` | Hono middleware: tenant extraction, ALS context |
| `packages/react-ui` | React components (published as `@stratum-hq/react`): tenant tree, config editor, permission editor |
| `packages/cli` | CLI: `init`, `migrate`, `scaffold`, `doctor` |
| `packages/create` | Project scaffolding: `npx @stratum-hq/create my-app` |
| `packages/test-utils` | Cross-tenant isolation test helpers |
| `packages/stratum` | npm name reservation (placeholder) |
| `packages/demo` | Demo application (MSSP hierarchy) |
| `packages/integration-tests` | Integration tests against real PostgreSQL. CI runs them on 16, 18 and 19 |

## Questions?

Open a [GitHub Issue](https://github.com/stratum-hq/stratum/issues). We're happy to help.
