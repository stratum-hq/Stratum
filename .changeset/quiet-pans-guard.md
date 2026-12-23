---
"@stratum-hq/lib": minor
---

`migrate()` and `migrateAllSchemas()` make no change to a schema that has a 2.0 migration, which is a name in `_migrations` that starts with three digits from 100 to 999 and an underscore, such as `100_`. Names of another form, such as `20240101_init.sql`, do not count. They give no error and log one line for each such schema. The new export `is20Schema(db, schema)` reports whether a schema has a 2.0 migration.
