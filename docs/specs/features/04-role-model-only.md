---
id: role-model-only
feature: Role model only
epic: "Epic 4: Role model only"
status: issued
issues: [680, 681, 682, 683, 684]
mockups: []
---

## Purpose

Since 1.8, Stratum has two ways to reach rows across tenants: membership in the control role, and the legacy path. The [2.0 schema](03-schema.md) keeps only the control role. This feature changes the code, the tools and the docs to match.

## User stories

- As an application developer, I want a clear error when `adminPool` is missing, so that I can correct the setup at once.
- As a new user, I want each example to use the safe setup, so that I do not have to change it later.

## Functional requirements

- FR-role-model-only-1: `new Stratum()` throws when `adminPool` is missing.
- FR-role-model-only-2: The type `StratumOptions` requires `adminPool`.
- FR-role-model-only-3: No library, control plane or CLI code sets or reads `app.bypass_rls`, except the check that refuses it in a policy.
- FR-role-model-only-4: `@stratum-hq/db-adapters` does not export `withRlsBypass`.
- FR-role-model-only-5: The control plane does not start without `DATABASE_ADMIN_URL`.
- FR-role-model-only-6: A CLI command that reads the Stratum tables across tenants exits with 1 without an admin login.
- FR-role-model-only-7: The CLI commands `stratum db lock` and `stratum db unlock` do not exist.
- FR-role-model-only-8: `allowLegacyKeyHashes` defaults to `false`.
- FR-role-model-only-9: `createPolicy`, `createIsolationPolicy`, `migrateTable` and `stratum doctor` refuse a policy that reads `app.bypass_rls` or calls `stratum_legacy_bypass()`.
- FR-role-model-only-10: Each example, guide, scaffold and generated project that creates a `Stratum` uses an admin login and an application login.

## User flows

```mermaid
flowchart TD
  A[Application starts with 2.0] --> B{adminPool set?}
  B -->|no| X[Error with the link to the guide]
  B -->|yes| C{enforceRls?}
  C -->|yes| D{Application login is limited?}
  D -->|no| Y[Error: name the problem]
  D -->|yes| E[Start]
  C -->|no| F[Check both logins and log each problem]
  F --> E
```

1. The application creates `Stratum` with `adminPool` and `pool`.
2. Without `adminPool`, the constructor throws.
3. `initialize()` checks both logins, as in 1.11.

## Screens & states

None.

## Behaviour rules

- `adminPool` and `pool` use different logins. The checks of 1.11 for this do not change. PGlite uses `createRestrictedPool` for `pool`, as in 1.11.
- `allowLegacyKeyHashes: true` and `STRATUM_ALLOW_LEGACY_KEY_HASHES=true` continue to work in 2.0.
- Without `STRATUM_API_KEY_HMAC_SECRET`, SHA-256 is the only hash, and `allowLegacyKeyHashes` has no effect, as in 1.x.
- A CLI command that works only on the tables of the user (for example `stratum migrate <table>`) needs no admin login.
- The development setup in the quick start creates both logins with one command.

## Data touched

None. The schema changes are in [2.0 schema](03-schema.md).

## Interfaces

Error of FR-1:

```
[stratum] adminPool is required since 2.0: a pool whose login is a member of the control role.
See https://docs.stratum-hq.org/guides/hardening-roles/
```

## Edge cases & failures

- An API key with a legacy key hash gets HTTP 401 in 2.0. The control plane logs one warning per process with the option name. The log does not contain the key.
- A table of the user has a policy that reads `app.bypass_rls`: Stratum does not change it. `stratum doctor` reports it as a failure.
- The variable `DATABASE_ADMIN_URL` is set but empty: the same error as when it is missing.

## Acceptance criteria

- AC1 (FR-1, FR-2): `new Stratum({ pool })` fails the type check, and throws the text above in JavaScript.
- AC2 (FR-3): a search of `packages/*/src` finds `bypass_rls` only in the policy check, the 2.0 migration and tests.
- AC3 (FR-4, FR-7): an import of `withRlsBypass` fails the type check. `stratum db lock` prints the unknown command error.
- AC4 (FR-5, FR-6): the control plane and `stratum doctor` exit with 1 and name `DATABASE_ADMIN_URL`.
- AC5 (FR-8): a key with a legacy key hash gets 401 by default and 200 with the option set to `true`.
- AC6 (FR-9): each of the three functions throws on a table with such a policy, and `doctor` exits with 1.
- AC7 (FR-10): a test finds no construction of `Stratum` without `adminPool` in `examples/`, `website/`, `docker/`, the scaffolds and the generated projects.
- AC8 (FR-10): the quick start works on an empty machine with Docker and Node.js 22.12.

## Out of scope

- A signed tenant context.
- A change of the read list of the application login.

## Open questions

None.
