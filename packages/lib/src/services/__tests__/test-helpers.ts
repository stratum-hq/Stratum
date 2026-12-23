import { vi } from "vitest";

export function createMockPool() {
  const mockClient = {
    query: vi.fn(),
    release: vi.fn(),
  };
  const mockPool = {
    connect: vi.fn().mockResolvedValue(mockClient),
  } as unknown as import("pg").Pool;
  return { mockPool, mockClient };
}

export function makeMockPool() {
  return {} as import("pg").Pool;
}

/**
 * Answer advisory lock statements without passing them to `query`, so a test's
 * queued results and call indexes cover only the statements that read or write
 * rows. Lock behavior is tested against real Postgres in integration-tests.
 */
export function skipAdvisoryLocks(query: (...args: unknown[]) => unknown) {
  return (sql: string, ...rest: unknown[]) =>
    sql.includes("pg_advisory_xact_lock") ? Promise.resolve({ rows: [] }) : query(sql, ...rest);
}
