import pg from "pg";
import { parse as parseConnectionString } from "pg-connection-string";
import { getDatabaseName } from "./manager.js";

export interface DatabasePoolManagerOptions {
  /**
   * Template connection config (host, port, user, password, ssl, etc.). The
   * database name is overridden per tenant, also in a `connectionString`. A
   * `connectionString` that is not a URL or a socket path is refused.
   */
  baseConnectionConfig: pg.PoolConfig;
  /** Maximum number of tenant pools to keep open simultaneously. Default: 50. */
  maxPools?: number;
  /**
   * Milliseconds an idle connection stays open inside a tenant pool before pg
   * closes it. The manager passes it to pg.Pool as idleTimeoutMillis. It does
   * not control LRU eviction. Default: 30000.
   */
  idleTimeoutMs?: number;
}

interface PoolEntry {
  pool: pg.Pool;
  lastUsed: number;
  /** Callers that received this pool from getPool and have not called releasePool. */
  refCount: number;
}

/**
 * Manages a collection of per-tenant pg.Pool instances.
 *
 * Pools are keyed by tenant slug and created on first access. Each getPool call
 * holds the pool until the caller calls releasePool. When the pool count reaches
 * maxPools, the least-recently-used pool that no caller holds is evicted. A pool
 * that a caller holds is never evicted, so the count can exceed maxPools while
 * every pool is in use.
 */
export class DatabasePoolManager {
  private readonly pools: Map<string, PoolEntry> = new Map();
  /** Holds that callers still have on pools that closePool or closeAll removed, by pool key. */
  private readonly closedHolds: Map<string, number> = new Map();
  private readonly baseConfig: pg.PoolConfig;
  private readonly maxPools: number;
  private readonly idleTimeoutMs: number;

  constructor(options: DatabasePoolManagerOptions) {
    this.baseConfig = options.baseConnectionConfig;
    // Refuse a connection string the manager cannot set a database name in
    // now, not on a tenant's first request.
    if (this.baseConfig.connectionString !== undefined) {
      withDatabase(this.baseConfig.connectionString, "postgres");
    }
    this.maxPools = options.maxPools ?? 50;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  }

  /**
   * Returns the pool for the tenant slug, and creates it on first access.
   * Each call holds the pool until the caller calls releasePool with the same
   * arguments. A held pool is never evicted.
   *
   * When a regionId is provided, the pool is keyed as `regionId:slug` to support
   * multi-region deployments where the same slug may exist in different regions.
   */
  async getPool(tenantSlug: string, regionId?: string): Promise<pg.Pool> {
    const dbName = getDatabaseName(tenantSlug);
    const poolKey = regionId ? `${regionId}:${tenantSlug}` : tenantSlug;

    // The lookup, the eviction choice and the insert run with no await between
    // them. Thus a concurrent call for the same key always finds this entry.
    let entry = this.pools.get(poolKey);
    let victim: pg.Pool | undefined;
    if (!entry) {
      if (this.pools.size >= this.maxPools) victim = this.takeLRU();
      entry = {
        pool: new pg.Pool({
          ...this.baseConfig,
          ...(this.baseConfig.connectionString !== undefined && {
            connectionString: withDatabase(this.baseConfig.connectionString, dbName),
          }),
          database: dbName,
          idleTimeoutMillis: this.idleTimeoutMs,
        }),
        lastUsed: Date.now(),
        refCount: 0,
      };
      // pg removes a broken idle connection itself and then emits "error" on
      // the pool. With no listener, that event ends the process.
      entry.pool.on("error", () => undefined);
      this.pools.set(poolKey, entry);
    }

    entry.lastUsed = Date.now();
    entry.refCount++;
    if (victim) {
      // The evicted pool belongs to a different tenant. Its end error must not
      // fail this request, which already has a usable pool.
      await victim.end().catch(() => undefined);
    }
    return entry.pool;
  }

  /**
   * Ends one hold on the pool that getPool returned for the same arguments.
   * Call it once for each getPool call. No-op if the pool is not tracked.
   *
   * Without a regionId, a bare slug also matches one region-prefixed pool
   * (`regionId:slug`), as closePool does. If the slug matches pools in more
   * than one region, the call releases nothing, because the manager cannot
   * tell which pool the caller holds. Pass the regionId in that case.
   */
  releasePool(tenantSlug: string, regionId?: string): void {
    const poolKey = this.resolveHeldKey(tenantSlug, regionId);
    if (poolKey === undefined) return;

    // The caller passes a key, not the pool, so the manager cannot tell a
    // hold on a closed pool from a hold on its replacement. It ends holds on
    // closed pools first. The replacement then counts as held for longer than
    // it is, which is safe: eviction never ends a pool that is in use.
    const closed = this.closedHolds.get(poolKey);
    if (closed !== undefined) {
      if (closed === 1) this.closedHolds.delete(poolKey);
      else this.closedHolds.set(poolKey, closed - 1);
      return;
    }

    const entry = this.pools.get(poolKey);
    if (!entry || entry.refCount === 0) return;
    entry.refCount--;
    entry.lastUsed = Date.now();
  }

  /** Closes and removes the pool for the given tenant slug. No-op if not found.
   * Accepts either a bare slug or a region-prefixed key (`regionId:slug`). */
  async closePool(tenantSlug: string, regionId?: string): Promise<void> {
    const poolKey = regionId ? `${regionId}:${tenantSlug}` : tenantSlug;
    // Also check for any region-prefixed key that ends with this slug when
    // no regionId is provided, so callers don't have to know the prefix.
    let resolvedKey = poolKey;
    if (!this.pools.has(poolKey) && !regionId) {
      for (const key of this.pools.keys()) {
        if (key === tenantSlug || key.endsWith(`:${tenantSlug}`)) {
          resolvedKey = key;
          break;
        }
      }
    }
    const entry = this.pools.get(resolvedKey);
    if (!entry) return;
    this.pools.delete(resolvedKey);
    this.recordClosedHolds(resolvedKey, entry);
    await entry.pool.end();
  }

  /** Closes all managed pools. Call during application shutdown. */
  async closeAll(): Promise<void> {
    const entries = Array.from(this.pools.entries());
    this.pools.clear();
    for (const [key, entry] of entries) this.recordClosedHolds(key, entry);
    await Promise.all(entries.map(([, entry]) => entry.pool.end()));
  }

  /** Keeps the holds of a removed pool, so that their releases do not reach a later pool for the key. */
  private recordClosedHolds(poolKey: string, entry: PoolEntry): void {
    if (entry.refCount === 0) return;
    this.closedHolds.set(poolKey, (this.closedHolds.get(poolKey) ?? 0) + entry.refCount);
  }

  /**
   * Returns the key that releasePool acts on: the exact key when the manager
   * tracks it, else the one region-prefixed key for a bare slug. Returns
   * undefined when no key or more than one key matches.
   */
  private resolveHeldKey(tenantSlug: string, regionId?: string): string | undefined {
    const poolKey = regionId ? `${regionId}:${tenantSlug}` : tenantSlug;
    if (this.pools.has(poolKey) || this.closedHolds.has(poolKey) || regionId) return poolKey;

    const matches = new Set<string>();
    for (const key of [...this.pools.keys(), ...this.closedHolds.keys()]) {
      if (key.endsWith(`:${tenantSlug}`)) matches.add(key);
    }
    return matches.size === 1 ? [...matches][0] : undefined;
  }

  /** Returns a snapshot of current pool statistics. */
  getStats(): { poolCount: number; activeConnections: number } {
    let activeConnections = 0;
    for (const entry of this.pools.values()) {
      // pg.Pool exposes totalCount (all clients) and idleCount; active = total - idle
      activeConnections +=
        (entry.pool as unknown as { totalCount: number }).totalCount -
        (entry.pool as unknown as { idleCount: number }).idleCount;
    }
    return { poolCount: this.pools.size, activeConnections };
  }

  /**
   * Removes the least-recently-used pool that no caller holds from the map and
   * returns it. The caller ends it. Returns undefined when every pool is held.
   */
  private takeLRU(): pg.Pool | undefined {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;

    for (const [key, entry] of this.pools.entries()) {
      if (entry.refCount === 0 && entry.lastUsed < oldestTime) {
        oldestTime = entry.lastUsed;
        oldestKey = key;
      }
    }

    if (oldestKey === undefined) return undefined;
    const entry = this.pools.get(oldestKey)!;
    this.pools.delete(oldestKey);
    return entry.pool;
  }
}

const SUPPORTED_CONNECTION_STRINGS =
  "a URL with // (postgresql://user:password@host:port/dbname?sslmode=require, " +
  "or postgresql:///dbname?host=/path/to/socket), a socket URL (socket:/path/to/socket?db=dbname), " +
  "or a socket path followed by a database name (/path/to/socket dbname)";

/**
 * Returns the connection string with its database name replaced. pg reads the
 * database name from a connection string before the `database` option.
 * Accepts the forms pg reads a database name from: a URL, a `socket:` URL
 * (its `db` parameter), and a socket path followed by a database name. The
 * result is parsed as pg parses it, and any other result is refused.
 */
function withDatabase(connectionString: string, database: string): string {
  const refuse = () =>
    new Error(
      "DatabasePoolManager: the manager could not set each tenant's database name in " +
        `baseConnectionConfig.connectionString. Use ${SUPPORTED_CONNECTION_STRINGS}.`,
    );
  let result: string;
  if (connectionString.startsWith("/")) {
    result = `${connectionString.split(" ")[0]} ${database}`;
  } else {
    let url: URL;
    try {
      url = new URL(connectionString);
    } catch {
      throw refuse();
    }
    if (url.protocol === "socket:") {
      url.searchParams.set("db", database);
    } else {
      url.pathname = `/${database}`;
    }
    result = url.toString();
  }
  if (parseConnectionString(result).database !== database) throw refuse();
  return result;
}
