---
"@stratum-hq/lib": major
---

2.0 schema. A new database gets its schema from one baseline file that uses no
extension. A 1.x database must have each 1.11 migration; `migrate()` then makes
the 2.0 changes in one transaction:

- The legacy path is removed. A session with `app.bypass_rls = 'on'` no longer
  reads across tenants, and `stratum_security` and `stratum_legacy_bypass()` do
  not exist. Only members of the control role read across tenants.
- `tenants.ancestry_ltree` is removed, with its index, triggers and functions.
  Tenant rows no longer contain `ancestry_ltree`.
- ID defaults use `gen_random_uuid()`. Stratum does not drop `ltree` or
  `uuid-ossp`.
- The webhook event `tenant.purged` is removed from stored webhooks. A webhook
  with no other event becomes inactive.

`migrate()` on a new database now throws, and creates no table, when it cannot
apply the control role.

The exports `ancestryLtreeDependents`, `changedLegacyPolicies`,
`controlRoleBlockers`, `controlRoleProblems`, `integrityProblems`,
`legacyBypassReferences`, `legacySwitchOn`, `membershipRevokes`,
`migrationNames`, `missingObjects`, `ownerStatements`, `readsEveryRow` and
`stratumSchemas` are removed.
