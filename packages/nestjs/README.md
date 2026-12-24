# @stratum-hq/nestjs

First-class [NestJS](https://nestjs.com) integration for [Stratum](https://github.com/stratum-hq/Stratum): a guard that resolves tenants from incoming requests, a `@Tenant()` parameter decorator, and a DI module.

Read the documentation at [docs.stratum-hq.org/packages/nestjs](https://docs.stratum-hq.org/packages/nestjs/).

## Installation

```bash
npm install @stratum-hq/nestjs @stratum-hq/sdk @stratum-hq/core
```

Peer dependencies: `@nestjs/common` and `@nestjs/core` 11 or 12, `reflect-metadata`.

## Quick Start

```typescript
import { Module } from "@nestjs/common";
import { StratumModule } from "@stratum-hq/nestjs";

// Without jwtSecret, the guard does not verify tokens and reads the tenant
// from the X-Tenant-ID header, which any client can send.
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  throw new Error("JWT_SECRET is required to verify bearer tokens.");
}

@Module({
  imports: [
    StratumModule.forRoot({
      controlPlaneUrl: "http://localhost:3001",
      apiKey: "sk_live_your_key",
      jwtSecret, // optional: enables JWT verification
      jwtClaimPath: "tenant_id",
    }),
  ],
})
export class AppModule {}
```

The module is `@Global()`, so import it once. Then use the guard and decorator in your controllers:

```typescript
import { Controller, Get, UseGuards } from "@nestjs/common";
import type { ResolvedTenantContext } from "@stratum-hq/core";
import { StratumGuard, Tenant } from "@stratum-hq/nestjs";

@Controller("data")
@UseGuards(StratumGuard)
export class DataController {
  @Get()
  getData(@Tenant() tenant: ResolvedTenantContext) {
    return { tenantId: tenant.tenant_id, config: tenant.resolved_config };
  }
}
```

## API

- **`StratumModule.forRoot(options)` / `forRootAsync(options)`**: register the SDK client for DI. `forRootAsync` supports `useFactory` + `inject` for config that depends on other providers (e.g. `ConfigService`).
- **`StratumGuard`**: resolves the tenant from a verified JWT claim, then the `X-Tenant-ID` header, then custom `resolvers`. When `jwtSecret` or `jwtVerify` is set, the guard reads the header only with `trustTenantHeader: true`, and it rejects a Bearer token that fails verification with 401. With `tenantHeader: false`, the guard never reads the tenant from a request header, so a resolver such as `hostResolver` of `@stratum-hq/sdk` can select it. Set `jwtAudience` / `jwtIssuer` to also reject tokens whose `aud` / `iss` claim does not match. Sets `req.tenant` (the `ResolvedTenantContext`), plus `req.impersonating` / `req.originalTenantId` when impersonation is enabled. Throws `UnauthorizedException` (401) if the request has no tenant ID, `NotFoundException` (404) if the tenant does not exist, `ForbiddenException` (403) if the tenant is suspended or access is denied, and `GoneException` (410) if the tenant is archived. A control plane timeout throws `GatewayTimeoutException` (504). A rejected SDK API key throws `InternalServerErrorException` (500) and writes the cause to `console.error`.
- **`@Tenant()`**: parameter decorator that extracts `req.tenant`.
- **`StratumContextInterceptor`**: binds the resolved context to AsyncLocalStorage so services can call `getTenantContext()` from `@stratum-hq/sdk` without the request object.

Optional `impersonation` and `resolvers` options let you support admin impersonation (`X-Impersonate-Tenant`) and subdomain-based resolution.

## Links

- Documentation: https://docs.stratum-hq.org/packages/nestjs/
- GitHub: https://github.com/stratum-hq/Stratum

## License

MIT © Christian Crank
