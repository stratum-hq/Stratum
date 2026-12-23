---
"@stratum-hq/mysql": patch
---

`withMysqlTenantScope` keeps the tenant condition in force when a `where` or `on` option is a `literal()` that contains `OR`.
