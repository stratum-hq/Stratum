import "reflect-metadata";
import { describe, it, expect, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import type { StratumClient } from "@stratum-hq/sdk";
import { StratumGuard } from "../stratum.guard.js";
import type { StratumModuleOptions } from "../stratum.module.js";

// An SDK of the peer range that does not know the option `tenantHeader`.
vi.mock("@stratum-hq/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stratum-hq/sdk")>();
  return {
    ...actual,
    resolveTenantId: (req: unknown, options: object) =>
      actual.resolveTenantId(req, Object.create(options, { tenantHeader: { value: undefined } })),
  };
});

const HEADER_TENANT = "22222222-2222-4222-8222-222222222222";
const OTHER_TENANT = "11111111-1111-4111-8111-111111111111";

const client = { resolveTenant: async (id: string) => ({ tenant_id: id }) } as unknown as StratumClient;

async function guardTenant(options: Partial<StratumModuleOptions>, headers: Record<string, string>) {
  const req: Record<string, unknown> = { headers };
  const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  await new StratumGuard(client, options as StratumModuleOptions).canActivate(context);
  return (req["tenant"] as { tenant_id: string }).tenant_id;
}

describe("tenantHeader: false with an SDK that ignores the option", () => {
  it.each([
    ["the default header", {}, "x-tenant-id"],
    ["a custom headerName", { headerName: "X-Org-ID" }, "x-org-id"],
    ["trustTenantHeader", { trustTenantHeader: true, jwtVerify: () => null }, "x-tenant-id"],
  ])("never reads the tenant from %s", async (_name, options, header) => {
    await expect(guardTenant({ ...options, tenantHeader: false }, { [header]: HEADER_TENANT })).rejects.toThrow(
      "Tenant ID could not be resolved",
    );
  });

  it("uses a custom resolver", async () => {
    const options = { tenantHeader: false, resolvers: [{ resolve: () => OTHER_TENANT }] };
    await expect(guardTenant(options, { "x-tenant-id": HEADER_TENANT })).resolves.toBe(OTHER_TENANT);
  });

  it("keeps the JWT step for options that are getters of a class", async () => {
    class Options {
      tenantHeader = false;
      get jwtVerify() {
        return () => ({ tenant_id: OTHER_TENANT });
      }
      get jwtClaimPath() {
        return "tenant_id";
      }
    }
    const options = new Options() as unknown as StratumModuleOptions;
    await expect(guardTenant(options, { authorization: "Bearer t", "x-tenant-id": HEADER_TENANT })).resolves.toBe(
      OTHER_TENANT,
    );
  });

  it("reads the tenant header without the option", async () => {
    await expect(guardTenant({}, { "x-tenant-id": HEADER_TENANT })).resolves.toBe(HEADER_TENANT);
  });
});
