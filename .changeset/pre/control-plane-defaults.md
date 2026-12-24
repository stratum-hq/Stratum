---
"@stratum-hq/lib": major
"@stratum-hq/control-plane": major
---

`allowLegacyKeyHashes` defaults to `false`. While
`STRATUM_API_KEY_HMAC_SECRET` is set, an API key with a legacy SHA-256 hash
does not authenticate, and the control plane answers 401. A process logs one
warning with the option name. To accept such a key, set the option to `true`,
or `STRATUM_ALLOW_LEGACY_KEY_HASHES=true` for the control plane. The
`STRATUM_LEGACY_KEY_HASHES_DEFAULT` process warning is removed.

The server and the migration command of the control plane exit with code 1 and
name `DATABASE_ADMIN_URL` when it is missing or empty. `npm run migrate` now
runs the migrations: before, it did nothing.
`GET /api/v1/health` always returns `admin_db`.
