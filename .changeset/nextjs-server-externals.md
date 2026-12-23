---
"@stratum-hq/create": patch
"@stratum-hq/lib": patch
---

A generated Next.js application has a `next.config.mjs` that keeps the Stratum server packages outside the bundle, so `next build` passes without `drizzle-orm`. The README of `@stratum-hq/lib` documents the setting.
