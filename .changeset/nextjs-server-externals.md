---
"@stratum-hq/create": patch
"@stratum-hq/lib": patch
---

A generated Next.js application builds when it imports its generated database modules. It has a `next.config.mjs` that keeps the Stratum server packages, and Knex or Sequelize, outside the bundle. Its relative imports have no `.js` suffix. The README of `@stratum-hq/lib` documents the setting.
