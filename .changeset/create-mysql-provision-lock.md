---
"@stratum-hq/create": patch
---

In a generated MySQL table-prefix project, a failed `npm run tenant:provision` removes only the tables of the tenant that it provisions, and in every MySQL project that provisions tenants the runs wait for each other. Before, when two runs overlapped and the first one failed, its cleanup could drop the tables of the second tenant. Projects that an earlier release generated do not change; to update one, copy `scripts/provision-tenant.mjs` from a new project.
