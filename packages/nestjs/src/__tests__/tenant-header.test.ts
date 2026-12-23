import "reflect-metadata";
import { describe, it, expect, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { hostResolver } from "@stratum-hq/sdk";
import type { StratumClient } from "@stratum-hq/sdk";
import type { TenantNode } from "@stratum-hq/core";
import { STRATUM_OPTIONS } from "../constants.js";
import { StratumGuard } from "../stratum.guard.js";
import { StratumModule } from "../stratum.module.js";
import type { StratumModuleOptions } from "../stratum.module.js";

const HOST_TENANT = "11111111-1111-4111-8111-111111111111";
const HEADER_TENANT = "22222222-2222-4222-8222-222222222222";

function makeClient() {
  return {
    resolveTenant: vi.fn(async (id: string) => ({ tenant_id: id })),
    resolveTenantByHost: vi.fn(async () => ({ id: HOST_TENANT }) as TenantNode),
  } as unknown as StratumClient;
}

function options(client: StratumClient, tenantHeader?: boolean): StratumModuleOptions {
  return {
    controlPlaneUrl: "http://127.0.0.1:1",
    apiKey: "sk_test_key",
    resolvers: [hostResolver(client)],
    tenantHeader,
  };
}

/** Send a request that has a tenant header and a Host header through the guard. */
async function guardTenant(moduleOptions: StratumModuleOptions, client: StratumClient) {
  const req: Record<string, unknown> = { headers: { host: "acme.example.com", "x-tenant-id": HEADER_TENANT } };
  const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  await new StratumGuard(client, moduleOptions).canActivate(context);
  return (req["tenant"] as { tenant_id: string }).tenant_id;
}

interface OptionsProvider {
  provide?: unknown;
  useValue?: StratumModuleOptions;
  useFactory?: () => StratumModuleOptions | Promise<StratumModuleOptions>;
}

describe("the tenantHeader option of StratumModule", () => {
  it.each([
    ["forRoot", (o: StratumModuleOptions) => StratumModule.forRoot(o)],
    ["forRootAsync", (o: StratumModuleOptions) => StratumModule.forRootAsync({ useFactory: () => o })],
  ])("gives the tenant of the Host header to the guard with false in %s", async (_name, register) => {
    const client = makeClient();
    const providers = register(options(client, false)).providers as OptionsProvider[];
    const provider = providers.find((p) => p.provide === STRATUM_OPTIONS)!;
    const moduleOptions = provider.useValue ?? (await provider.useFactory!());
    await expect(guardTenant(moduleOptions, client)).resolves.toBe(HOST_TENANT);
  });

  it("reads the tenant header before the resolvers by default", async () => {
    const client = makeClient();
    await expect(guardTenant(options(client), client)).resolves.toBe(HEADER_TENANT);
  });
});
