---
"@stratum-hq/create": patch
---

`npm run db:init` of a generated MongoDB project can run again, after a failure and after a complete run. Before, a run that created the role but not the user made every later run stop with "Role already exists". Projects that an earlier release generated do not change; to update one, copy `scripts/db-init.mjs` from a new project.
