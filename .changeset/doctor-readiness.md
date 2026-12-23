---
"@stratum-hq/cli": minor
"@stratum-hq/lib": minor
---

`stratum doctor` reports if a database is ready for 2.0. `stratum doctor --target 2.0` exits with 1 when a readiness check fails, and each failed check names its action. Without `--target`, a failed readiness check is a warning and the exit code does not change. The checks compare the row-level security of every Stratum table, in each schema with Stratum tables, with the policies that Stratum creates. A check that counts rows passes only when the login can read every row. `lib` exports the queries of these checks.
