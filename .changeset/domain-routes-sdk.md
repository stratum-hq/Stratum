---
"@stratum-hq/control-plane": minor
"@stratum-hq/sdk": minor
---

Add the HTTP routes for custom domains (`/api/v1/tenants/:id/domains`) and for the tenant of a request host (`GET /api/v1/tenants/by-host`), and the `StratumClient` methods `listTenantDomains`, `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `resolveTenantByHost`. Only a global API key with the `admin` scope can verify a domain. A host selects a tenant and does not authenticate a user.

The control plane now accepts a path parameter of up to 254 characters, because a domain name can have 253. The limit was 100.
