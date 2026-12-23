---
"@stratum-hq/cli": minor
---

`stratum doctor` warns when the PostgreSQL server is older than the release that has the row-level security fixes for its major version: 15.20, 16.16, 17.12, 18.7 or 19.0. The warning does not change the exit code.
