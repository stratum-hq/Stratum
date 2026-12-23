---
"@stratum-hq/lib": minor
---

`migrate()` and `migrateAllSchemas()` make no change to a schema that is on 2.0: `_migrations` has a name that starts with three digits from 100 to 999 and an underscore, such as `100_`, and the table `tenants` has no column `ancestry_ltree`. A name of the application alone does not stop the migrations. They give no error and log one line for each such schema, which names the migration. The new export `is20Schema(db, schema)` reports whether a schema is on 2.0.
