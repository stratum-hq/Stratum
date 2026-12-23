---
"@stratum-hq/cli": minor
"@stratum-hq/lib": minor
---

`stratum doctor` reports if a database is ready for 2.0. `stratum doctor --target 2.0` exits with 1 when a readiness check fails, and each failed check names its action. Without `--target`, a failed readiness check is a warning and the exit code does not change. `lib` exports the queries of these checks.
