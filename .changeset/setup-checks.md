---
"@stratum-hq/lib": major
"@stratum-hq/cli": minor
"@stratum-hq/control-plane": major
---

`stratum doctor`, `stratum health`, `initialize()` with `enforceRls: true` and
the control plane use one definition of a safe application login.

- The definition covers the roles that the login can use with `SET ROLE`,
  column privileges and the `TRIGGER` privilege. It applies also while the
  control role is not applied.
- Outside development and test, the control plane does not start with an unsafe
  application login, as 1.x did with one login.
- `stratum doctor` and `stratum health` exit with code 1 for such a login.
  `health` also exits with code 1 for the other isolation faults that `doctor`
  fails, and for a database without the Stratum schema.
- `doctor`, `health` and `scan` check the tables in the schemas on the search
  path of the application login, and print these schemas.
- `doctor` runs the integrity check of the Stratum schema, warns about a control
  role with `SUPERUSER` or `BYPASSRLS`, and prints the number of active API keys
  with a legacy hash.
- `health` and `scan` name the upgrade guide on a 1.x database.
- `@stratum-hq/lib` exports `schemaIntegrityProblems()`, and the report of
  `inspectRoleModel()` has `controlRoleIssues`.
