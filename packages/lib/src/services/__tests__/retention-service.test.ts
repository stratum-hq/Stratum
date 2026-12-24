import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../pool-helpers.js", () => ({
  withClient: vi.fn(),
  withTransaction: vi.fn(),
}));

import { TenantNotFoundError } from "@stratum-hq/core";
import * as poolHelpers from "../../pool-helpers.js";
import * as retentionService from "../retention-service.js";

function makeMockPool() {
  return {} as import("pg").Pool;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("purgeExpiredData", () => {
  it("deletes expired records and returns total count", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn()
      .mockResolvedValueOnce({ rowCount: 5 })  // webhook_deliveries
      .mockResolvedValueOnce({ rowCount: 3 })  // webhook_events
      .mockResolvedValueOnce({ rowCount: 10 }); // audit_logs

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await retentionService.purgeExpiredData(pool, 30);

    expect(result).toEqual({ deleted_count: 18 });
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[0][0]).toContain("webhook_deliveries");
    expect(mockQuery.mock.calls[1][0]).toContain("webhook_events");
    expect(mockQuery.mock.calls[2][0]).toContain("audit_logs");
  });

  it("uses default 90-day retention when not specified", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn().mockResolvedValue({ rowCount: 0 });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await retentionService.purgeExpiredData(pool);

    expect(mockQuery).toHaveBeenCalledTimes(3);
  });
});

describe("purgeTenant", () => {
  it("deletes all tenant data in FK-safe order", async () => {
    const pool = makeMockPool();
    const tenantRow = { slug: "acme", isolation_strategy: "SHARED_RLS", status: "active" };
    // Pre-check on its own connection: child count, then the tenant's storage.
    const readQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ count: 0 }] })
      .mockResolvedValueOnce({ rows: [tenantRow] });
    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: readQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });
    const mockQuery = vi.fn()
      // Query 1: lock the tenant row
      .mockResolvedValueOnce({ rows: [tenantRow] })
      // Query 2: child count check
      .mockResolvedValueOnce({ rows: [{ count: 0 }] })
      // Queries 3-14: deletes in FK order
      .mockResolvedValue({ rowCount: 0 });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await retentionService.purgeTenant(pool, "tenant-123");

    // 1 row lock + 1 child check + 11 deletes (config, permissions by
    // tenant_id, permissions by source_tenant_id, api_keys, roles,
    // webhook_deliveries, webhook_events, webhooks, consent_records,
    // audit_logs, tenants). A SHARED_RLS tenant has no storage to drop.
    expect(mockQuery).toHaveBeenCalledTimes(13);
    expect(mockQuery.mock.calls[0][0]).toContain("FOR UPDATE");
    expect(mockQuery.mock.calls[1][0]).toContain("COUNT");
    // Then FK-ordered deletes
    expect(mockQuery.mock.calls[2][0]).toContain("config_entries");
    expect(mockQuery.mock.calls[3][0]).toContain("permission_policies");
    expect(mockQuery.mock.calls[4][0]).toContain("permission_policies");
    expect(mockQuery.mock.calls[5][0]).toContain("api_keys");
    expect(mockQuery.mock.calls[6][0]).toContain("roles");
    // Last delete is the tenant itself
    expect(mockQuery.mock.calls[12][0]).toContain("DELETE FROM tenants");
    // Verify tenant_id parameter
    expect(mockQuery.mock.calls[2][1]).toEqual(["tenant-123"]);
  });
});

describe("purgeTenant of a tenant that does not exist", () => {
  const found = { slug: "acme", isolation_strategy: "DB_PER_TENANT", status: "active" };

  function mockReads(before: object[], locked: object[]) {
    const readQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [{ count: 0 }] })
      .mockResolvedValueOnce({ rows: before });
    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) =>
      fn({ query: readQuery } as unknown as import("pg").PoolClient));
    const query = vi.fn().mockResolvedValueOnce({ rows: locked }).mockResolvedValue({ rows: [{ count: 0 }] });
    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) =>
      fn({ query } as unknown as import("pg").PoolClient));
    return query;
  }

  it("throws TenantNotFoundError before it opens the transaction", async () => {
    mockReads([], []);
    await expect(retentionService.purgeTenant(makeMockPool(), "tenant-123")).rejects.toBeInstanceOf(TenantNotFoundError);
    expect(poolHelpers.withTransaction).not.toHaveBeenCalled();
  });

  it("throws TenantNotFoundError and deletes nothing when the row is gone at the lock", async () => {
    const query = mockReads([{ ...found, isolation_strategy: "SHARED_RLS" }], []);
    await expect(retentionService.purgeTenant(makeMockPool(), "tenant-123")).rejects.toBeInstanceOf(TenantNotFoundError);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("exportTenantData", () => {
  it("returns structured data for the tenant", async () => {
    const pool = makeMockPool();
    const tenantRow = { id: "tenant-123", name: "Test Corp" };
    const mockQuery = vi.fn()
      .mockResolvedValueOnce({ rows: [tenantRow] })   // tenants
      .mockResolvedValueOnce({ rows: [] })             // config_entries
      .mockResolvedValueOnce({ rows: [] })             // permission_policies
      .mockResolvedValueOnce({ rows: [] })             // api_keys
      .mockResolvedValueOnce({ rows: [] })             // webhooks
      .mockResolvedValueOnce({ rows: [] })             // webhook_events
      .mockResolvedValueOnce({ rows: [] })             // webhook_deliveries
      .mockResolvedValueOnce({ rows: [] })             // audit_logs
      .mockResolvedValue({ rows: [] });                // consent_records and later

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await retentionService.exportTenantData(pool, "tenant-123");

    expect(result.tenant).toEqual(tenantRow);
    expect(result.config_entries).toEqual([]);
    expect(result.permission_policies).toEqual([]);
    expect(result.api_keys).toEqual([]);
    expect(result.webhooks).toEqual([]);
    expect(result.webhook_events).toEqual([]);
    expect(result.webhook_deliveries).toEqual([]);
    expect(result.audit_logs).toEqual([]);
    expect(result.consent_records).toEqual([]);
    expect(result.tenant_domains).toEqual([]);
  });

  it("returns null tenant when not found", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn().mockResolvedValue({ rows: [] });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await retentionService.exportTenantData(pool, "nonexistent");

    expect(result.tenant).toBeNull();
    // 14 queries: tenant, config, permissions, api_keys, webhooks,
    // webhook_events, webhook_deliveries, audit_logs, consent_records,
    // usage_events, abac_policies, roles, principal_roles, tenant_domains
    expect(mockQuery).toHaveBeenCalledTimes(14);
  });
});
