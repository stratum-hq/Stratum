---
"@stratum-hq/sdk": minor
---

Add `hostResolver`, a tenant resolver for the Express and Fastify middleware that finds the tenant of the `Host` header, or of the host that `getHost` returns. Add the middleware option `tenantHeader`: with `false`, the middleware never reads the tenant from a request header. A host selects a tenant and does not authenticate a user. A failed host lookup gives an `Error` without an HTTP status, with the error of the client as its `cause`.

Fix: `app.register(fastifyPlugin, { client })` now type-checks with Fastify 5. The `done` callback of `fastifyPlugin` takes `err?: Error`.
