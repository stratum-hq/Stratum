---
"@stratum-hq/db-adapters": major
---

`withRlsBypass` is removed. Run cross-tenant work on a pool whose login is a
member of the control role.

`createPolicy`, `createIsolationPolicy` and `migrateTable` refuse a table with a
policy that reads `app.bypass_rls` or calls `stratum_legacy_bypass()`. The
`STRATUM_GUC_BYPASS_POLICY` process warning and `tablePolicyWarnings` are
removed, and `permissivePolicyIssue` reports such a policy.
