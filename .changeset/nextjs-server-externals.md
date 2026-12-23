---
"@stratum-hq/cli": patch
"@stratum-hq/create": patch
"@stratum-hq/lib": patch
---

A generated Next.js application builds when it imports its generated database modules. It has a `next.config.mjs` that keeps the Stratum server packages, and Knex or Sequelize, outside the bundle. Its relative imports have no `.js` suffix. The README of `@stratum-hq/lib` documents the setting. For a Next.js project with the direct library, `stratum init` prints the setting to add. A generated project that constructs `Stratum` has random values for `STRATUM_ENCRYPTION_KEY` and `STRATUM_HKDF_SALT` in `.env.example`.
