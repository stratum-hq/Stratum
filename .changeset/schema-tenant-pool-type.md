---
"@stratum-hq/db-adapters": patch
---

`createSchemaTenantPool` now returns the type `SchemaTenantPool`, whose `query(text, values)` agrees with the behavior at run time. Before, the type was `SchemaRawAdapter`, and a correct call gave a type error. Code that gives the result an explicit type `SchemaRawAdapter` must use `SchemaTenantPool`.
