---
"@stratum-hq/nestjs": major
"@stratum-hq/hono": major
"@stratum-hq/db-adapters": major
"@stratum-hq/mysql": minor
"@stratum-hq/create": minor
---

The peer ranges now accept only versions that CI tests.

- `@stratum-hq/nestjs`: `@nestjs/common` and `@nestjs/core` `^11.0.0 || ^12.0.0` (was `>=10.0.0`).
- `@stratum-hq/hono`: `hono` `^4.0.0 || ^5.0.0` (was `>=4.0.0`). The package now also compiles with Hono 4.0.0.
- `@stratum-hq/db-adapters`: `drizzle-orm` `>=0.45.2 <1.0.0` (was `>=0.29.0`).
- `@stratum-hq/mysql`: `knex` `^3.0.1` (was `>=3.0.0`). The published package of Knex 3.0.0 does not load.
- `@stratum-hq/create`: a new Hono project uses Hono 5, and a new NestJS project uses NestJS 12.
