import { describe, it, expect } from "vitest";
import type { Mock } from "vitest";
import { TenantNotFoundError } from "@stratum-hq/core";
import { createMockStratum, buildTestApp, authHeaders, setupAdminApiKey } from "./test-helpers.js";

describe("POST /api/v1/tenants/:id/purge of a tenant that does not exist", () => {
  it("answers 404 TENANT_NOT_FOUND", async () => {
    const stratum = createMockStratum();
    setupAdminApiKey(stratum);
    const id = "00000000-0000-4000-8000-000000000000";
    (stratum.purgeTenant as Mock).mockRejectedValue(new TenantNotFoundError(id));
    const app = await buildTestApp(stratum);

    const response = await app.inject({ method: "POST", url: `/api/v1/tenants/${id}/purge`, headers: authHeaders() });
    await app.close();

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("TENANT_NOT_FOUND");
  });
});
