import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock pool-helpers before importing config-service
vi.mock("../../pool-helpers.js", () => ({
  withClient: vi.fn(),
  withTransaction: vi.fn(),
}));

// Mock crypto module
vi.mock("../../crypto.js", () => ({
  encrypt: vi.fn((plaintext: string) => `encrypted:${plaintext}`),
  decrypt: vi.fn((encrypted: string) => {
    if (encrypted.startsWith("encrypted:")) {
      return encrypted.slice("encrypted:".length);
    }
    return encrypted;
  }),
}));

import * as poolHelpers from "../../pool-helpers.js";
import * as configService from "../config-service.js";
import { makeMockPool, skipAdvisoryLocks } from "./test-helpers.js";
import {
  TenantNotFoundError,
  TenantArchivedError,
  ConfigLockedError,
  ConfigNotFoundError,
} from "@stratum-hq/core";

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// resolveConfig
// ---------------------------------------------------------------------------
describe("resolveConfig", () => {
  it("resolves config across a 3-level hierarchy (root -> MSP -> client)", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // Query 1: SELECT ancestry_path for client tenant (non-archived)
    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/root-id/msp-id" }],
    });

    // Query 2: batch-load config entries for all ancestors + self
    mockQuery.mockResolvedValueOnce({
      rows: [
        // root sets "theme" and "max_users"
        {
          tenant_id: "root-id",
          key: "theme",
          value: "dark",
          locked: false,
          sensitive: false,
          source_tenant_id: "root-id",
        },
        {
          tenant_id: "root-id",
          key: "max_users",
          value: 100,
          locked: false,
          sensitive: false,
          source_tenant_id: "root-id",
        },
        // MSP overrides "theme", adds "region"
        {
          tenant_id: "msp-id",
          key: "theme",
          value: "light",
          locked: false,
          sensitive: false,
          source_tenant_id: "msp-id",
        },
        {
          tenant_id: "msp-id",
          key: "region",
          value: "us-east",
          locked: false,
          sensitive: false,
          source_tenant_id: "msp-id",
        },
        // Client overrides "max_users"
        {
          tenant_id: "client-id",
          key: "max_users",
          value: 50,
          locked: false,
          sensitive: false,
          source_tenant_id: "client-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "client-id");

    // theme: MSP overrides root -> "light", inherited from client's perspective
    expect(result.theme.value).toBe("light");
    expect(result.theme.inherited).toBe(true);
    expect(result.theme.source_tenant_id).toBe("msp-id");

    // max_users: client overrides root -> 50, not inherited
    expect(result.max_users.value).toBe(50);
    expect(result.max_users.inherited).toBe(false);
    expect(result.max_users.source_tenant_id).toBe("client-id");

    // region: MSP sets it, inherited to client
    expect(result.region.value).toBe("us-east");
    expect(result.region.inherited).toBe(true);
    expect(result.region.source_tenant_id).toBe("msp-id");
  });

  it("inherits config from parent when child has no override", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "parent-id",
          key: "feature_flag",
          value: true,
          locked: false,
          sensitive: false,
          source_tenant_id: "parent-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "child-id");

    expect(result.feature_flag.value).toBe(true);
    expect(result.feature_flag.inherited).toBe(true);
    expect(result.feature_flag.source_tenant_id).toBe("parent-id");
  });

  it("child can override parent values", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "parent-id",
          key: "color",
          value: "blue",
          locked: false,
          sensitive: false,
          source_tenant_id: "parent-id",
        },
        {
          tenant_id: "child-id",
          key: "color",
          value: "red",
          locked: false,
          sensitive: false,
          source_tenant_id: "child-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "child-id");

    expect(result.color.value).toBe("red");
    expect(result.color.inherited).toBe(false);
    expect(result.color.source_tenant_id).toBe("child-id");
  });

  it("locked keys cannot be overridden by children", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "parent-id",
          key: "security_policy",
          value: "strict",
          locked: true,
          sensitive: false,
          source_tenant_id: "parent-id",
        },
        // Child attempts to override locked key
        {
          tenant_id: "child-id",
          key: "security_policy",
          value: "relaxed",
          locked: false,
          sensitive: false,
          source_tenant_id: "child-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "child-id");

    // Parent's locked value prevails
    expect(result.security_policy.value).toBe("strict");
    expect(result.security_policy.locked).toBe(true);
    expect(result.security_policy.source_tenant_id).toBe("parent-id");
  });

  it("sensitive (encrypted) values are decrypted during resolution", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/" }],
    });

    // Sensitive entry. setConfig stores JSON.stringify(encrypt(JSON.stringify(value)))
    // and the pg driver parses the JSONB back on read, so entry.value as the
    // resolver sees it is the single encrypted string: encrypt(JSON.stringify(value)).
    // The code then does: JSON.parse(decrypt(entry.value as string)).
    const encryptedPayload = `encrypted:${JSON.stringify("my-secret")}`;
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "root-id",
          key: "api_key",
          value: encryptedPayload,
          locked: false,
          sensitive: true,
          source_tenant_id: "root-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "root-id");

    expect(result.api_key.value).toBe("my-secret");
  });

  it("archived ancestors are excluded from inheritance chain", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // ancestry path includes an archived ancestor
    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/root-id/archived-id" }],
    });

    // The SQL query joins with tenants WHERE status != 'archived',
    // so archived-id's entries won't be returned
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "root-id",
          key: "setting",
          value: "from-root",
          locked: false,
          sensitive: false,
          source_tenant_id: "root-id",
        },
        // archived-id's entry is NOT returned due to the JOIN filter
        // child has no override
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "child-id");

    // Only root's value is present; archived ancestor's config is excluded
    expect(result.setting.value).toBe("from-root");
    expect(result.setting.source_tenant_id).toBe("root-id");
  });

  it("handles empty ancestry path (root tenant)", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          tenant_id: "root-id",
          key: "root_setting",
          value: "value",
          locked: false,
          sensitive: false,
          source_tenant_id: "root-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.resolveConfig(pool, "root-id");

    expect(result.root_setting.value).toBe("value");
    expect(result.root_setting.inherited).toBe(false);
  });

  it("throws TenantArchivedError when tenant itself is archived", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // First query: ancestry_path query returns no rows (status='archived' filtered out)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // Second query: check if tenant exists at all
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "archived-tenant" }] });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(configService.resolveConfig(pool, "archived-tenant")).rejects.toThrow(
      TenantArchivedError,
    );
  });

  it("throws TenantNotFoundError when tenant does not exist", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    vi.mocked(poolHelpers.withClient).mockImplementation(async (_pool, fn) => {
      const client = { query: mockQuery } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(configService.resolveConfig(pool, "nonexistent")).rejects.toThrow(
      TenantNotFoundError,
    );
  });
});

// ---------------------------------------------------------------------------
// batchSetConfig
// ---------------------------------------------------------------------------
describe("batchSetConfig", () => {
  it("rolls back the whole batch when one key is locked, and writes nothing", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // Query 1: SELECT ancestry_path
    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    // Query 2: batch-load ancestor locks
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          key: "locked_key",
          locked: true,
          source_tenant_id: "parent-id",
          tenant_id: "parent-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.batchSetConfig(pool, "child-id", [
      { key: "locked_key", value: "attempt" },
      { key: "open_key", value: "new-value" },
    ]);

    expect(result.rolled_back).toBe(true);
    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.results).toHaveLength(2);

    expect(result.results[0].key).toBe("locked_key");
    expect(result.results[0].status).toBe("error");
    expect(result.results[0].error).toContain("locked");

    expect(result.results[1].key).toBe("open_key");
    expect(result.results[1].status).toBe("error");
    expect(result.results[1].entry).toBeUndefined();
    expect(result.results[1].error).toContain("'locked_key'");

    // No INSERT was issued: only the ancestry and lock queries ran.
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("rolls back the whole batch when an entry is invalid", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();
    mockQuery.mockResolvedValueOnce({ rows: [{ ancestry_path: "/" }] });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.batchSetConfig(pool, "root-id", [
      { key: "ok", value: 1 },
      { key: "bad", value: () => 1 },
      { key: "", value: 1 },
    ]);

    expect(result.rolled_back).toBe(true);
    expect(result.succeeded).toBe(0);
    expect(result.results[1].error).toContain("JSON");
    expect(result.results[2].error).toContain("non-empty string");
    expect(result.results[0].error).toContain("rolled back");
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it("all keys succeed when none are locked", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // Query 1: SELECT ancestry_path
    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    // Query 2: no locked keys
    mockQuery.mockResolvedValueOnce({ rows: [] });

    // Query 3: no sensitive keys
    mockQuery.mockResolvedValueOnce({ rows: [] });

    // Query 4 & 5: two INSERT queries succeed
    const makeEntry = (key: string) => ({
      id: `entry-${key}`,
      tenant_id: "child-id",
      key,
      value: JSON.stringify("val"),
      locked: false,
      sensitive: false,
      source_tenant_id: "child-id",
      inherited: false,
      created_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-01-01T00:00:00.000Z",
    });

    mockQuery.mockResolvedValueOnce({ rows: [makeEntry("key_a")] });
    mockQuery.mockResolvedValueOnce({ rows: [makeEntry("key_b")] });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.batchSetConfig(pool, "child-id", [
      { key: "key_a", value: "val" },
      { key: "key_b", value: "val" },
    ]);

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.results.every((r) => r.status === "ok")).toBe(true);
  });

  it("all keys locked yields all errors", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        { key: "k1", locked: true, source_tenant_id: "parent-id", tenant_id: "parent-id" },
        { key: "k2", locked: true, source_tenant_id: "parent-id", tenant_id: "parent-id" },
      ],
    });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.batchSetConfig(pool, "child-id", [
      { key: "k1", value: "a" },
      { key: "k2", value: "b" },
    ]);

    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.results.every((r) => r.status === "error")).toBe(true);
  });

  it("throws TenantNotFoundError when tenant does not exist", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({ rows: [] });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(
      configService.batchSetConfig(pool, "nonexistent", [{ key: "k", value: "v" }]),
    ).rejects.toThrow(TenantNotFoundError);
  });

  it("root tenant with no ancestors skips lock check", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    // Root has ancestry_path "/"
    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/" }],
    });

    // No lock query issued for root (ancestorIds.length === 0)
    // Sensitive-key lookup: none
    mockQuery.mockResolvedValueOnce({ rows: [] });

    // INSERT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "entry-1",
          tenant_id: "root-id",
          key: "setting",
          value: JSON.stringify("val"),
          locked: false,
          sensitive: false,
          source_tenant_id: "root-id",
          inherited: false,
          created_at: "2024-01-01T00:00:00.000Z",
          updated_at: "2024-01-01T00:00:00.000Z",
        },
      ],
    });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    const result = await configService.batchSetConfig(pool, "root-id", [
      { key: "setting", value: "val" },
    ]);

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);
    // 3 queries: ancestry_path + sensitive-key lookup + INSERT (no lock check)
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes("locked = true"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// setConfig
// ---------------------------------------------------------------------------
describe("setConfig", () => {
  it("throws ConfigLockedError when ancestor has locked the key", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn();

    mockQuery.mockResolvedValueOnce({
      rows: [{ ancestry_path: "/parent-id" }],
    });

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          key: "locked_key",
          locked: true,
          source_tenant_id: "parent-id",
          tenant_id: "parent-id",
        },
      ],
    });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(
      configService.setConfig(pool, "child-id", "locked_key", { value: "override", locked: false, sensitive: false }),
    ).rejects.toThrow(ConfigLockedError);
  });
});

// ---------------------------------------------------------------------------
// deleteConfig
// ---------------------------------------------------------------------------
describe("deleteConfig", () => {
  it("throws ConfigNotFoundError when key does not exist", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn().mockResolvedValueOnce({ rowCount: 0 });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(
      configService.deleteConfig(pool, "tenant-id", "nonexistent_key"),
    ).rejects.toThrow(ConfigNotFoundError);
  });

  it("deletes successfully when key exists", async () => {
    const pool = makeMockPool();
    const mockQuery = vi.fn().mockResolvedValueOnce({ rowCount: 1 });

    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });

    await expect(
      configService.deleteConfig(pool, "tenant-id", "existing_key"),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// sensitive flag on writes
// ---------------------------------------------------------------------------
describe("config writes keep the sensitive flag of the key", () => {
  type Row = { tenant_id: string; key: string };

  // Answers each query by its SQL: the tenant row, no locks, the given
  // sensitive rows, and an INSERT that echoes its parameters.
  function mockWrite(ancestryPath: string, sensitiveRows: Row[]) {
    const mockQuery = vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM tenants")) {
        return { rows: [{ id: "child-id", status: "active", ancestry_path: ancestryPath }] };
      }
      if (sql.includes("INSERT INTO config_entries")) {
        const [tenant_id, key, value, locked, sensitive] = params;
        return { rows: [{ tenant_id, key, value, locked, sensitive, source_tenant_id: tenant_id }] };
      }
      if (sql.includes("sensitive = true")) {
        return { rows: sensitiveRows };
      }
      return { rows: [] };
    });
    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });
    return mockQuery;
  }

  function insertParams(mockQuery: ReturnType<typeof mockWrite>) {
    return mockQuery.mock.calls
      .filter(([sql]) => sql.includes("INSERT INTO config_entries"))
      .map(([, params]) => params);
  }

  it("stores an override of a key an ancestor marked sensitive as sensitive and encrypted", async () => {
    const mockQuery = mockWrite("/parent-id", [{ tenant_id: "parent-id", key: "api_secret" }]);

    const entry = await configService.setConfig(makeMockPool(), "child-id", "api_secret", { value: "child-value" });

    expect(entry.sensitive).toBe(true);
    const [params] = insertParams(mockQuery);
    expect(params[1]).toBe("api_secret");
    expect(params[2]).toBe(JSON.stringify(`encrypted:${JSON.stringify("child-value")}`));
    expect(params[4]).toBe(true);
  });

  it("keeps the flag when the override passes sensitive: false for a key an ancestor marked sensitive", async () => {
    const mockQuery = mockWrite("/root-id/parent-id", [{ tenant_id: "root-id", key: "api_secret" }]);

    await configService.setConfig(makeMockPool(), "child-id", "api_secret", { value: "v", sensitive: false });

    const [params] = insertParams(mockQuery);
    expect(params[2]).toBe(JSON.stringify(`encrypted:${JSON.stringify("v")}`));
    expect(params[4]).toBe(true);
  });

  it("keeps the tenant's own sensitive flag when the write omits it", async () => {
    const mockQuery = mockWrite("/", [{ tenant_id: "child-id", key: "own_secret" }]);

    await configService.setConfig(makeMockPool(), "child-id", "own_secret", { value: "v" });

    const [params] = insertParams(mockQuery);
    expect(params[2]).toBe(JSON.stringify(`encrypted:${JSON.stringify("v")}`));
    expect(params[4]).toBe(true);
  });

  it("clears the tenant's own sensitive flag on an explicit sensitive: false", async () => {
    const mockQuery = mockWrite("/", [{ tenant_id: "child-id", key: "own_secret" }]);

    await configService.setConfig(makeMockPool(), "child-id", "own_secret", { value: "v", sensitive: false });

    const [params] = insertParams(mockQuery);
    expect(params[2]).toBe(JSON.stringify("v"));
    expect(params[4]).toBe(false);
  });

  it("stores a key that no tenant marked sensitive as before", async () => {
    const mockQuery = mockWrite("/parent-id", []);

    await configService.setConfig(makeMockPool(), "child-id", "plain", { value: 1 });

    const [params] = insertParams(mockQuery);
    expect(params[2]).toBe(JSON.stringify(1));
    expect(params[4]).toBe(false);
  });

  it("batchSetConfig stores overrides of keys an ancestor marked sensitive as sensitive", async () => {
    const mockQuery = mockWrite("/parent-id", [{ tenant_id: "parent-id", key: "api_secret" }]);

    const result = await configService.batchSetConfig(makeMockPool(), "child-id", [
      { key: "api_secret", value: "a", sensitive: false },
      { key: "plain", value: "b" },
    ]);

    expect(result.succeeded).toBe(2);
    const [secretParams, plainParams] = insertParams(mockQuery);
    expect(secretParams[2]).toBe(JSON.stringify(`encrypted:${JSON.stringify("a")}`));
    expect(secretParams[4]).toBe(true);
    expect(plainParams[2]).toBe(JSON.stringify("b"));
    expect(plainParams[4]).toBe(false);
  });

  it("batchSetConfig keeps the tenant's own flag when omitted and clears it on explicit false", async () => {
    const mockQuery = mockWrite("/", [
      { tenant_id: "child-id", key: "kept" },
      { tenant_id: "child-id", key: "cleared" },
    ]);

    await configService.batchSetConfig(makeMockPool(), "child-id", [
      { key: "kept", value: 1 },
      { key: "cleared", value: 2, sensitive: false },
    ]);

    const [keptParams, clearedParams] = insertParams(mockQuery);
    expect(keptParams[4]).toBe(true);
    expect(clearedParams[4]).toBe(false);
    expect(clearedParams[2]).toBe(JSON.stringify(2));
  });
});

describe("storing a key as sensitive applies the flag to descendant overrides", () => {
  type DescendantRow = { id: string; tenant_id: string; key: string; value: unknown };

  function mockTree(ancestryPath: string, descendantRows: DescendantRow[]) {
    const mockQuery = vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes("FROM tenants WHERE id")) {
        return { rows: [{ id: "mid-id", status: "active", ancestry_path: ancestryPath }] };
      }
      if (sql.includes("INSERT INTO config_entries")) {
        const [tenant_id, key, value, locked, sensitive] = params;
        return { rows: [{ tenant_id, key, value, locked, sensitive, source_tenant_id: tenant_id }] };
      }
      if (sql.includes("sensitive = false")) {
        const keys = params[2] as string[];
        return { rows: descendantRows.filter((r) => keys.includes(r.key)) };
      }
      return { rows: [] };
    });
    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) => {
      const client = { query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient;
      return fn(client);
    });
    return mockQuery;
  }

  const updates = (mockQuery: ReturnType<typeof mockTree>) =>
    mockQuery.mock.calls.filter(([sql]) => sql.includes("UPDATE config_entries")).map(([, params]) => params);

  it("encrypts and flags descendant overrides of the key in the same transaction", async () => {
    const mockQuery = mockTree("/root-id", [
      { id: "row-1", tenant_id: "leaf-id", key: "api_secret", value: "leaf-value" },
    ]);
    const applied: Array<{ tenant_id: string; key: string }> = [];

    await configService.setConfig(makeMockPool(), "mid-id", "api_secret", { value: "v", sensitive: true }, applied);

    const descendantQuery = mockQuery.mock.calls.find(([sql]) => sql.includes("sensitive = false"))!;
    expect(descendantQuery[1]).toEqual(["/root-id/mid-id", "/root-id/mid-id/%", ["api_secret"]]);
    expect(updates(mockQuery)).toEqual([["row-1", JSON.stringify(`encrypted:${JSON.stringify("leaf-value")}`)]]);
    expect(applied).toEqual([{ tenant_id: "leaf-id", key: "api_secret" }]);
  });

  it("leaves descendants alone when the key is not stored as sensitive", async () => {
    const mockQuery = mockTree("/root-id", [
      { id: "row-1", tenant_id: "leaf-id", key: "plain", value: "leaf-value" },
    ]);

    await configService.setConfig(makeMockPool(), "mid-id", "plain", { value: 1 });

    expect(mockQuery.mock.calls.some(([sql]) => sql.includes("sensitive = false"))).toBe(false);
    expect(updates(mockQuery)).toEqual([]);
  });

  it("batchSetConfig applies the flag to descendant overrides of each sensitive key", async () => {
    const mockQuery = mockTree("/", [
      { id: "row-1", tenant_id: "leaf-id", key: "a_secret", value: 1 },
      { id: "row-2", tenant_id: "leaf-id", key: "plain", value: 2 },
    ]);
    const applied: Array<{ tenant_id: string; key: string }> = [];

    const result = await configService.batchSetConfig(
      makeMockPool(),
      "mid-id",
      [
        { key: "a_secret", value: "x", sensitive: true },
        { key: "plain", value: "y" },
      ],
      applied,
    );

    expect(result.succeeded).toBe(2);
    expect(updates(mockQuery)).toEqual([["row-1", JSON.stringify(`encrypted:${JSON.stringify(1)}`)]]);
    expect(applied).toEqual([{ tenant_id: "leaf-id", key: "a_secret" }]);
  });
});

describe("batchSetConfig with a key that appears more than once", () => {
  it("rolls back the batch and names the repeated key", async () => {
    const mockQuery = vi.fn(async (sql: string) => {
      if (sql.includes("FROM tenants WHERE id")) return { rows: [{ id: "t", status: "active", ancestry_path: "/" }] };
      return { rows: [] };
    });
    vi.mocked(poolHelpers.withTransaction).mockImplementation(async (_pool, fn) =>
      fn({ query: skipAdvisoryLocks(mockQuery) } as unknown as import("pg").PoolClient),
    );

    const result = await configService.batchSetConfig(makeMockPool(), "t", [
      { key: "api_secret", value: "a", sensitive: true },
      { key: "api_secret", value: "b" },
    ]);

    expect(result.rolled_back).toBe(true);
    expect(result.succeeded).toBe(0);
    expect(result.results[1].error).toContain("'api_secret'");
    expect(result.results[1].error).toContain("more than once");
    expect(result.results[0].error).toContain("rolled back");
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes("INSERT"))).toBe(false);
  });
});
