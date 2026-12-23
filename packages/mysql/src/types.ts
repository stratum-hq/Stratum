// ─── Structural types for MySQL (no hard dependency on mysql2 driver) ───

/**
 * A value that Stratum passes to `execute()`. mysql2 types the `execute()`
 * values more narrowly than `query()` values, so `unknown[]` here would make a
 * mysql2 connection unassignable to MysqlConnectionLike.
 */
export type MysqlExecuteValue = string | number | boolean | Date | null;

export interface MysqlConnectionLike {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  execute(sql: string, values?: MysqlExecuteValue[]): Promise<unknown>;
  release(): void;
  end(): Promise<void>;
}

export interface MysqlPoolLike {
  getConnection(): Promise<MysqlConnectionLike>;
  /** Resolves to `[rows, fields]`, as mysql2's promise API does. */
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  end(): Promise<void>;
}

// ─── Adapter interface ───

export interface MysqlAdapter {
  purgeTenantData(tenantSlug: string): Promise<PurgeResult>;
  getStats(): AdapterStats;
}

export interface PurgeResult {
  success: boolean;
  tablesProcessed: number;
  rowsDeleted: number;
  errors: Array<{ table: string; error: Error }>;
}

export interface AdapterStats {
  strategy: string;
  [key: string]: unknown;
}

// ─── Options ───

export interface MysqlSharedAdapterOptions {
  /** The MysqlPoolLike instance to use. */
  pool: MysqlPoolLike;
  /** The database name to use. */
  databaseName: string;
}

export interface MysqlTableAdapterOptions {
  /** The MysqlPoolLike instance to use. */
  pool: MysqlPoolLike;
  /** The database name to use. */
  databaseName: string;
  /**
   * Every base table name that has a per-tenant copy. Required by
   * scopedTable, which only accepts these base names, and by
   * purgeTenantData, which drops exactly `{base}_{slug}` for each entry and
   * nothing else.
   * No entry may be another entry followed by `_`, since `{base}_{slug}` would
   * then be ambiguous between two tenants.
   */
  baseTables?: string[];
}

export interface MysqlDatabaseAdapterOptions {
  /** Factory function to create a new pool for a connection URI. */
  createPool: (uri: string) => MysqlPoolLike | Promise<MysqlPoolLike>;
  /** Base connection URI (database name will be replaced per-tenant). */
  baseUri: string;
  /** Maximum number of cached pools. Default: 20. */
  maxPools?: number;
  /**
   * Milliseconds a pool that no caller holds can stay unused before the
   * manager closes it. The manager also checks at this interval, capped at
   * 2^31 - 1. `0` or `Infinity` turns the idle check off. A negative value or
   * NaN throws a RangeError. Default: 60000.
   */
  idleTimeoutMs?: number;
}

export interface MysqlPoolManagerOptions {
  /** Factory function to create a new pool for a connection URI. */
  createPool: (uri: string) => MysqlPoolLike | Promise<MysqlPoolLike>;
  /** Base connection URI. */
  baseUri: string;
  /** Maximum number of cached pools. Default: 20. */
  maxPools?: number;
  /**
   * Milliseconds a pool that no caller holds can stay unused before the
   * manager closes it. The manager also checks at this interval, capped at
   * 2^31 - 1. `0` or `Infinity` turns the idle check off. A negative value or
   * NaN throws a RangeError. Default: 60000.
   */
  idleTimeoutMs?: number;
}
