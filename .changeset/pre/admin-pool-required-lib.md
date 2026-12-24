---
"@stratum-hq/lib": major
---

`adminPool` is required. `new Stratum()` without it throws, and the type
`StratumOptions` requires it. The library no longer sets or reads
`app.bypass_rls`.

- `withClient` and `withTransaction` change no session setting. Give them, the
  services and `migrate()` a pool whose login is a member of the control role.
- The `STRATUM_NO_ADMIN_POOL` deprecation warning is removed.
- `initialize()` no longer warns about the legacy switch, and the report of
  `inspectRoleModel()` has no `legacyBypass` field.
