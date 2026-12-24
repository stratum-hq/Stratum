---
"@stratum-hq/cli": minor
"@stratum-hq/compliance": minor
"@stratum-hq/control-plane": major
"@stratum-hq/core": major
"@stratum-hq/create": minor
"@stratum-hq/db-adapters": major
"@stratum-hq/hono": major
"@stratum-hq/lib": major
"@stratum-hq/mongodb": minor
"@stratum-hq/mysql": minor
"@stratum-hq/nestjs": major
"@stratum-hq/react": major
"@stratum-hq/sdk": major
"@stratum-hq/test-utils": minor
---

The package requires Node.js 22.12 or later. Releases before 22.12
are not supported. Upgrade Node.js before you upgrade the package. Projects that
`@stratum-hq/create` generates require Node.js 22.12 or later too.

On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
`Warning`, so `--no-deprecation` does not hide it.

To upgrade from 1.x, follow the guide
[Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).
