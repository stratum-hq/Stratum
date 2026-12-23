import { warnDeprecated } from "@stratum-hq/core";
import { BaseAdapter } from "../base-adapter.js";
import pg from "pg";

// Structural type to avoid a hard runtime dependency on sequelize.
// Using a minimal interface matching only what this adapter uses.
interface SequelizeLike {
  query(sql: string, options?: Record<string, unknown>): Promise<unknown>;
  transaction<T>(fn: (t: unknown) => Promise<T>): Promise<T>;
  addHook(hookName: string, fn: (...args: unknown[]) => void | Promise<void>): void;
}

/** The last scoped query on each connection that a caller's transaction uses. */
const lastOnConnection = new WeakMap<object, Promise<unknown>>();

/**
 * Runs `fn` after the earlier scoped queries on the transaction's connection.
 * Setting the tenant and running the query are two statements, so two queries
 * at the same time could otherwise run with each other's tenant. A savepoint
 * has its own transaction object but shares the connection of its parent.
 */
function inTurn<T>(transaction: object, fn: () => Promise<T>): Promise<T> {
  const key = (transaction as { connection?: object }).connection ?? transaction;
  const result = (lastOnConnection.get(key) ?? Promise.resolve()).then(fn);
  lastOnConnection.set(key, result.catch(() => undefined));
  return result;
}

/**
 * @deprecated Removed in 2.0. Use a Sequelize transaction that sets the tenant,
 * as `@stratum-hq/create` generates it.
 */
export class SequelizeAdapter extends BaseAdapter {
  constructor(pool: pg.Pool) {
    super(pool);
    // sequelizeWithTenantScope creates an adapter, so the two share this warning.
    warnDeprecated(
      "STRATUM_SEQUELIZE_ADAPTER",
      "SequelizeAdapter and sequelizeWithTenantScope are deprecated and will be removed in 2.0. " +
        "Run each query in a Sequelize transaction that first calls " +
        "set_config('app.current_tenant_id', ..., true), as @stratum-hq/create generates it.",
    );
  }

  /**
   * Returns a proxy-like object wrapping the given Sequelize instance so that
   * every call to `query()` runs inside a transaction where `set_config` is
   * called first.  This guarantees that the tenant context and the actual query
   * execute on the same connection, preventing RLS context leaks across
   * connection-pool hops.
   *
   * With `options.transaction`, the tenant is set on that transaction and the
   * query runs on it. The tenant stays set until the transaction ends.
   *
   * contextFn should return the current tenant ID (e.g. from AsyncLocalStorage).
   * When contextFn returns an empty string, `query()` throws instead of
   * running the query. Use the unwrapped Sequelize instance for system or
   * admin queries that run without a tenant.
   */
  withTenantScope(sequelize: SequelizeLike, contextFn: () => string): SequelizeLike {
    const original = sequelize;

    const wrappedQuery = async (sql: string, options?: Record<string, unknown>) => {
      const tenantId = contextFn();
      if (!tenantId) {
        throw new Error(
          "Tenant context is required for database operations. " +
          "Use the unwrapped instance for system/admin operations."
        );
      }
      const runOn = async (t: unknown) => {
        await original.query(
          `SELECT set_config('app.current_tenant_id', $1, true)`,
          { bind: [tenantId], transaction: t } as Record<string, unknown>,
        );
        return original.query(sql, { ...options, transaction: t } as Record<string, unknown>);
      };
      const callerTransaction = options?.transaction;
      return callerTransaction
        ? inTurn(callerTransaction, () => runOn(callerTransaction))
        : original.transaction(runOn);
    };

    return {
      query: wrappedQuery,
      transaction: original.transaction.bind(original),
      addHook: original.addHook.bind(original),
    };
  }
}

/**
 * Wraps a Sequelize instance, as `SequelizeAdapter.withTenantScope` does.
 *
 * @deprecated Removed in 2.0. See {@link SequelizeAdapter}.
 */
export function withTenantScope(
  sequelize: SequelizeLike,
  contextFn: () => string,
  pool: pg.Pool,
): SequelizeLike {
  const adapter = new SequelizeAdapter(pool);
  return adapter.withTenantScope(sequelize, contextFn);
}
