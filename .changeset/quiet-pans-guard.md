---
"@stratum-hq/lib": minor
---

`migrate()` and `migrateAllSchemas()` make no change to a schema that has a 2.0 migration, which is a name in `_migrations` that starts with a number of 100 or higher. They give no error and log one line for each such schema. The new export `is20Schema(db, schema)` reports whether a schema has a 2.0 migration.
