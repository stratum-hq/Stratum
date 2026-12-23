---
"@stratum-hq/core": minor
"@stratum-hq/lib": minor
"@stratum-hq/db-adapters": minor
"@stratum-hq/mysql": minor
"@stratum-hq/sdk": minor
"@stratum-hq/control-plane": minor
"@stratum-hq/cli": minor
---

Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.
