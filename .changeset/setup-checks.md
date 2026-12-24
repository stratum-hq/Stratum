---
"@stratum-hq/lib": major
"@stratum-hq/cli": minor
"@stratum-hq/control-plane": major
---

`stratum doctor`, `stratum health`, `initialize()` with `enforceRls: true` and
the control plane use one definition of a safe application login.

- A safe application login:
  - is not a superuser, has no `BYPASSRLS` and no `REPLICATION`, and cannot use
    a role that has one of them with `SET ROLE`;
  - does not have the rights of `pg_read_server_files`,
    `pg_write_server_files` or `pg_execute_server_program`;
  - is not a member of the control role, and is not the admin login;
  - owns no Stratum object and not the Stratum schema, and cannot create
    objects in that schema;
  - writes no Stratum table or column, reads no credential table or column,
    and has no `TRIGGER` privilege on a Stratum table.
- The definition applies with and without the control role on the tables.
- When a `role` setting makes a connection run as another role than its login,
  `stratum doctor` and `stratum health` check both.
- Outside development and test, the control plane does not start with an unsafe
  application login. Before you upgrade the control plane, run
  `stratum db roles --apply` to set the grants of the application login, then
  run `stratum doctor` and correct each failure that it reports.
- `stratum doctor` and `stratum health` exit with code 1 for such a login.
  `health` also exits with code 1 for the other isolation faults that `doctor`
  fails.
- `doctor` and `health` warn about views and `SECURITY DEFINER` functions that
  run with the rights of a superuser, a `BYPASSRLS` role or a member of the
  control role, and that the application login can use.
- `doctor`, `health` and `scan` check the tables in the schemas on the search
  path of the application login, and print these schemas.
- `doctor` runs the integrity check of the Stratum schema, warns about a control
  role with `SUPERUSER` or `BYPASSRLS`, and prints the number of active API keys
  with a legacy hash.
- `health` and `scan` name the upgrade guide on a 1.x database.
- `@stratum-hq/lib` exports `schemaIntegrityProblems()`, and the report of
  `inspectRoleModel()` has `controlRoleIssues`.
