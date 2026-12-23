---
id: tenant-by-host
feature: Tenant lookup by host
epic: "Epic 1: Tenant lookup by host"
status: issued
issues: [662, 663, 664, 665, 666, 667]
mockups: []
---

## Purpose

Many applications give each tenant a subdomain (`acme.example.app`) or a custom domain (`portal.acme.com`). Stratum has only an example for this today. This feature finds the tenant from the host of a request.

## User stories

- As an application developer, I want to find the tenant from the request host, so that I do not write this code myself.
- As an application developer, I want to store the custom domains of a tenant, so that each tenant can use its own address.
- As a database operator, I want an unverified domain to have no effect, so that a tenant cannot take the domain of another tenant.

## Functional requirements

- FR-tenant-by-host-1: The library adds a custom domain to a tenant with `addTenantDomain`.
- FR-tenant-by-host-2: A new custom domain is unverified.
- FR-tenant-by-host-3: The library sets a custom domain to verified with `verifyTenantDomain`.
- FR-tenant-by-host-4: The library removes a custom domain with `removeTenantDomain`.
- FR-tenant-by-host-5: The library lists the custom domains of a tenant with `listTenantDomains`.
- FR-tenant-by-host-6: `resolveTenantByHost` returns the tenant whose slug matches the subdomain of a configured base domain.
- FR-tenant-by-host-7: `resolveTenantByHost` returns the tenant that has the host as a verified custom domain.
- FR-tenant-by-host-8: `resolveTenantByHost` returns `null` for each other host.
- FR-tenant-by-host-9: The control plane has an endpoint for each of these functions.
- FR-tenant-by-host-10: The SDK has a client method for each endpoint.
- FR-tenant-by-host-11: The SDK exports `hostResolver`, a tenant resolver for its Express and Fastify middleware.
- FR-tenant-by-host-12: Each change of a custom domain writes an audit entry when the caller passes an audit context.
- FR-tenant-by-host-13: `exportTenantData` includes the custom domains of the tenant.
- FR-tenant-by-host-14: `purgeTenant` removes the custom domains of the tenant.
- FR-tenant-by-host-15: A docs page describes the setup with subdomains and custom domains.
- FR-tenant-by-host-16: Only a global API key with the scope `admin` can set a custom domain to verified over HTTP.
- FR-tenant-by-host-17: The SDK middleware has an option `tenantHeader`. With the value `false`, it does not read the tenant from a request header.

## User flows

```mermaid
flowchart TD
  A[Request with a host] --> B[Normalize the host]
  B --> C{Valid host name?}
  C -->|no| N[null]
  C -->|yes| D{One label below a base domain?}
  D -->|yes| E[Change - to _ and find the slug]
  D -->|no| F{Host is a base domain or below one?}
  F -->|yes| N
  F -->|no| G[Find a verified custom domain]
  E --> H{Tenant found, and active or suspended?}
  G --> H
  H -->|yes| T[Tenant]
  H -->|no| N
```

1. The application passes the host of the request.
2. Stratum changes the host to lower case. It removes the port and one final dot.
3. If the host is one label below a base domain, Stratum changes each `-` in the label to `_` and finds the tenant with this slug.
4. If the host is a base domain, or more than one label below it, the result is `null`.
5. For each other host, Stratum finds a verified custom domain.
6. If the tenant does not exist, or is pending or archived, the result is `null`.

## Screens & states

None.

## Behaviour rules

- A host selects a tenant. It does not authenticate a user. The docs page says this first.
- `hostResolver` reads only the `Host` header. For a proxy, the caller passes the option `getHost`. Stratum never reads `X-Forwarded-Host` by default.
- When a request also has a verified token with a tenant claim, the existing binding rules of the SDK middleware apply without a change.
- `addTenantDomain` accepts a domain name with at least two labels and at most 253 characters. Each label has 1 to 63 characters from `a-z`, `0-9` and `-`, and does not start or end with `-`. It converts the input to lower case. The caller converts an international name to its ASCII form.
- `addTenantDomain` refuses an IP address, a wildcard, a port and a path.
- Many tenants can have the same unverified domain. Only one tenant can have it as a verified domain.
- `verifyTenantDomain` does no DNS request. The application checks the ownership before the call. The docs page shows an example with a DNS TXT record.
- `verifyTenantDomain` on a verified domain of the same tenant changes nothing and succeeds.
- `listTenantDomains` orders by `domain`.
- An active or suspended tenant resolves. The caller reads its `status`. A pending or archived tenant gives `null`. This differs from `getTenantBySlug`, which throws for each tenant that is not active.
- `tenantHeader` defaults to `true`, as in 1.10. Without a JWT configuration, the middleware reads the tenant header before the custom resolvers. An application that finds the tenant from the host sets `tenantHeader: false`. The example on the docs page does this. The value `false` wins over the options `trustTenantHeader` and `headerName`. The opt-in header for impersonation does not change.
- Domains are not inherited from a parent tenant.

| HTTP operation | Scope |
|---|---|
| List, resolve | `read` |
| Add, remove | `write` |
| Verify | `operator`: a global API key with the scope `admin` |

A tenant-scoped key reaches only its tenant and the tenants below it. It cannot verify a domain, because the owner of the application checks the ownership and not the tenant.

## Data touched

New migration in 1.11:

| Column of `tenant_domains` | Type | Rule |
|---|---|---|
| `id` | `uuid` | Primary key, default `gen_random_uuid()` |
| `tenant_id` | `uuid` | Not null, references `tenants(id)`, `ON DELETE CASCADE` |
| `domain` | `text` | Not null, lower case |
| `verified_at` | `timestamptz` | Null while unverified |
| `created_at` | `timestamptz` | Not null, default `now()` |

- Unique: (`tenant_id`, `domain`).
- Unique: `domain` where `verified_at` is not null.
- The table gets the same row-level security as `api_keys`: forced RLS, the tenant policy, the control role policy, and no privilege for the application login.
- The migration creates `stratum_apply_control_role()` again with the table. Migration 032 does not change. The unit test that compares the lists of `role-model.ts` with migration 032 compares them with the newest definition instead. The hardening guide names the new file.
- The policy check of `stratum doctor` includes the table.

## Interfaces

Library (`Stratum`):

```ts
addTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<TenantDomain>
verifyTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<TenantDomain>
removeTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<void>
listTenantDomains(tenantId: string): Promise<TenantDomain[]>
resolveTenantByHost(host: string, options?: { baseDomains?: string[] }): Promise<TenantNode | null>
```

HTTP:

| Method and path | Body or query | Success | Errors |
|---|---|---|---|
| `GET /api/v1/tenants/:id/domains` | none | 200, array | 404 |
| `POST /api/v1/tenants/:id/domains` | `{ "domain": "portal.acme.com" }` | 201, domain | 400, 404, 409 |
| `POST /api/v1/tenants/:id/domains/:domain/verify` | none | 200, domain | 403, 404, 409 |
| `DELETE /api/v1/tenants/:id/domains/:domain` | none | 204 | 404 |
| `GET /api/v1/tenants/by-host` | `host`, `base_domain` (can repeat) | 200, tenant | 400, 404 |

SDK: `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain`, `listTenantDomains`, `resolveTenantByHost`, and:

```ts
hostResolver(client: StratumClient, options?: { baseDomains?: string[]; getHost?: (req: unknown) => string | undefined }): TenantResolver
```

New option of the Express and Fastify middleware: `tenantHeader?: boolean`, default `true`.

Audit actions: `tenant_domain.added`, `tenant_domain.verified`, `tenant_domain.removed`.

Host name syntax: RFC 1123 section 2.1, <https://www.rfc-editor.org/rfc/rfc1123#section-2.1>.

## Edge cases & failures

- The same tenant adds the same domain again: `TenantDomainConflictError`, HTTP 409.
- A second tenant verifies a domain that is verified for a first tenant: `TenantDomainConflictError`, HTTP 409. The error does not name the first tenant.
- Two tenants verify the same domain at the same time: one succeeds, one gets the conflict.
- `by-host` finds a tenant outside the scope of the key: HTTP 404, the same body as for an unknown host.
- `hostResolver` gets `null` from the control plane: the middleware continues with its next resolver.
- `hostResolver` cannot reach the control plane: the middleware reports the error. It does not continue as if the host is unknown.
- The tenant does not have the domain: `TenantDomainNotFoundError`, HTTP 404.
- A pending, suspended or archived tenant adds or verifies a domain: the existing errors for the status of the tenant, as for webhooks.
- A key with a tenant scope uses an unknown tenant ID: HTTP 403, as on the other routes.
- A slug that ends with `_` has no valid subdomain. The docs page says this.
- `by-host` must not match the route `/api/v1/tenants/:id`.

## Acceptance criteria

- AC1 (FR-1, FR-2, FR-3, FR-7): a host with a custom domain resolves to `null` before `verifyTenantDomain`, and to the tenant after it.
- AC2 (FR-4): the host resolves to `null` after `removeTenantDomain`.
- AC3 (FR-5): the list shows verified and unverified domains in the order of `domain`.
- AC4 (FR-6): with the base domain `example.app`, `Acme-Corp.example.app:443` resolves to the tenant with the slug `acme_corp`.
- AC5 (FR-8): `example.app`, `a.b.example.app`, `unknown.example.app`, an IP address and an empty string resolve to `null`.
- AC6 (FR-1, FR-3): on a real PostgreSQL, two tenants verify one domain in parallel, and exactly one call succeeds.
- AC7 (FR-9, FR-10): the SDK contract test calls each endpoint. A key of a sibling tenant gets 403 on the `:id` routes and 404 on `by-host`.
- AC8 (FR-11, FR-17): with `tenantHeader: false`, the Express and Fastify tests set the tenant from the `Host` header. A request that also has a tenant header and `X-Forwarded-Host` for another tenant gets the tenant of the `Host` header.
- AC9 (FR-12, FR-13, FR-14): the audit log has the three actions. The export contains the domains. No row stays after the purge.
- AC10: the application login gets a permission error on `SELECT` from `tenant_domains`.
- AC11 (FR-16): a tenant-scoped key with `admin` gets 403 on `verify`, and the domain stays unverified.
- AC12 (FR-8): a pending and an archived tenant give `null`. A suspended tenant resolves with the status `suspended`.
- AC13 (FR-15): the docs site builds with the page, and the page is in the sidebar.

## Out of scope

- TLS certificates, DNS requests and wildcard custom domains.
- Screens in `@stratum-hq/react`.
- Resolvers for Hono, NestJS and Next.js. The docs page shows how to call `resolveTenantByHost` there.

## Open questions

None.
