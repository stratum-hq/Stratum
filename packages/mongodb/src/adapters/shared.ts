import type {
  MongoAdapter,
  MongoSharedAdapterOptions,
  PurgeResult,
  AdapterStats,
  DatabaseLike,
  CollectionLike,
  MongoIndexDirection,
} from "../types.js";
import { ALLOWED_PROXY_METHODS } from "../types.js";
import {
  assertTenantId,
  aggregatePurgeResults,
  stripTenantIdFromUpdate,
  assertSafeAggregatePipeline,
  scopeBulkWriteOperations,
  scopeFilter,
  copyOptions,
  tenantCondition,
  assertBulkWriteFilterTenant,
} from "../utils.js";

/**
 * Creates a Proxy over a CollectionLike that injects tenant_id into every operation.
 *
 * - Read queries (find, findOne, countDocuments, distinct, deleteOne, deleteMany, updateOne, updateMany):
 *   tenant_id is merged into the filter argument. A filter whose own tenant_id
 *   condition is anything but the current tenant's ID throws (see assertFilterTenant).
 * - Write operations (insertOne, insertMany): tenant_id is added to each document.
 * - Aggregate: a $match stage for tenant_id is prepended.
 * - bulkWrite: tenant_id is injected into each operation's filter/document.
 * - createIndex: passed through without modification.
 * - Any other method: throws an Error (fail-closed).
 */
export function createTenantScopedCollection(
  collection: CollectionLike,
  tenantId: string,
): CollectionLike {
  assertTenantId(tenantId);

  const allowedSet = new Set<string>(ALLOWED_PROXY_METHODS);

  // Non-method properties that should pass through to the target.
  const passthroughProps = new Set(["collectionName", "constructor", "then"]);

  return new Proxy(collection, {
    get(target, prop: string | symbol) {
      if (typeof prop === "symbol") {
        return (target as unknown as Record<symbol, unknown>)[prop];
      }

      // Pass through well-known non-method properties
      if (passthroughProps.has(prop)) {
        return (target as unknown as Record<string, unknown>)[prop];
      }

      // Block any method not in the allowlist (fail-closed)
      if (!allowedSet.has(prop)) {
        return () => {
          throw new Error(
            `Method '${prop}' is not supported on tenant-scoped collections. Use the raw collection for admin operations.`,
          );
        };
      }

      switch (prop) {
        case "find":
          return (filter?: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return guardFindCursor(target.find(scopeFilter(filter, tenantId, opts), opts), tenantId, opts);
          };

        case "findOne":
          return (filter?: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.findOne(scopeFilter(filter, tenantId, opts), opts);
          };

        case "insertOne":
          return (doc: Record<string, unknown>, options?: unknown) => {
            return target.insertOne({ ...doc, tenant_id: tenantId }, copyOptions(options));
          };

        case "insertMany":
          return (docs: Record<string, unknown>[], options?: unknown) => {
            return target.insertMany(
              docs.map((doc) => ({ ...doc, tenant_id: tenantId })),
              copyOptions(options),
            );
          };

        case "updateOne":
          return (filter: Record<string, unknown>, update: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.updateOne(scopeFilter(filter, tenantId, opts), stripTenantIdFromUpdate(update), opts);
          };

        case "updateMany":
          return (filter: Record<string, unknown>, update: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.updateMany(scopeFilter(filter, tenantId, opts), stripTenantIdFromUpdate(update), opts);
          };

        case "deleteOne":
          return (filter: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.deleteOne(scopeFilter(filter, tenantId, opts), opts);
          };

        case "deleteMany":
          return (filter: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.deleteMany(scopeFilter(filter, tenantId, opts), opts);
          };

        case "aggregate":
          return (pipeline: Record<string, unknown>[], options?: unknown) => {
            const safePipeline = assertSafeAggregatePipeline(pipeline);
            const opts = copyOptions(options);
            const tenantMatch = () => ({ $match: { tenant_id: tenantCondition(tenantId, opts) } });
            return guardAggregationCursor(
              target.aggregate([tenantMatch(), ...safePipeline], opts),
              tenantMatch,
              safePipeline,
            );
          };

        case "countDocuments":
          return (filter?: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.countDocuments(scopeFilter(filter, tenantId, opts), opts);
          };

        case "distinct":
          return (field: string, filter?: Record<string, unknown>, options?: unknown) => {
            const opts = copyOptions(options);
            return target.distinct(field, scopeFilter(filter, tenantId, opts), opts);
          };

        case "bulkWrite":
          return (operations: unknown[], options?: unknown) => {
            assertBulkWriteFilterTenant(operations, tenantId);
            const scoped = scopeBulkWriteOperations(operations, tenantId);
            return target.bulkWrite(scoped, copyOptions(options));
          };

        case "createIndex":
          return (spec: Record<string, MongoIndexDirection>, options?: unknown) => {
            return target.createIndex(spec, options);
          };

        default:
          // All allowed methods are handled above; this is unreachable.
          return (target as unknown as Record<string, unknown>)[prop];
      }
    },
  });
}

type CursorRecord = Record<string, unknown>;
type CursorMethod = (this: unknown, ...args: unknown[]) => unknown;

/** Replaces a cursor method on the instance, if the cursor has it. */
function overrideCursorMethod(
  cursor: CursorRecord,
  name: string,
  wrap: (original: CursorMethod) => CursorMethod,
): void {
  const original = cursor[name];
  if (typeof original === "function") {
    Object.defineProperty(cursor, name, { value: wrap(original as CursorMethod), configurable: false, writable: false });
  }
}

/**
 * Keeps a find cursor scoped after it is returned: any later replacement of the
 * cursor's filter (e.g. via `.filter()`) is checked and still carries tenant_id, reading the
 * filter returns a copy (so editing it in place has no effect), a collation set
 * on the cursor cannot widen the tenant condition, and clones are guarded the
 * same way.
 */
function guardFindCursor<T>(cursor: T, tenantId: string, options?: Record<string, unknown>): T {
  if (cursor === null || typeof cursor !== "object") return cursor;
  const c = cursor as unknown as CursorRecord;
  let collated = options;
  if ("cursorFilter" in c) {
    let current: Record<string, unknown> = { ...(c.cursorFilter as Record<string, unknown>) };
    Object.defineProperty(c, "cursorFilter", {
      configurable: false,
      enumerable: true,
      get: () => ({ ...current, tenant_id: tenantCondition(tenantId, collated) }),
      set: (value: Record<string, unknown>) => {
        current = scopeFilter(value, tenantId);
      },
    });
  }
  overrideCursorMethod(c, "collation", (original) => function (this: unknown, collation: unknown) {
    collated = { collation };
    return original.call(this, collation);
  });
  overrideCursorMethod(c, "count", (original) => function (this: unknown, countOptions: unknown) {
    const opts = copyOptions(countOptions);
    if (opts?.collation) collated = opts;
    return original.call(this, opts);
  });
  overrideCursorMethod(c, "clone", (original) => function (this: unknown) {
    return guardFindCursor(original.call(this), tenantId, collated);
  });
  return cursor;
}

/**
 * Keeps an aggregation cursor safe after it is returned: stages appended later
 * (via `.addStage()` or builder methods such as `.lookup()`) are validated, and
 * clones are guarded the same way.
 *
 * The validated stages are held here, not on the cursor. Reading the cursor's
 * `pipeline` returns a fresh copy that starts with the tenant $match, so
 * editing that array or its stages in place cannot change what runs.
 */
function guardAggregationCursor<T>(
  cursor: T,
  tenantMatch: () => Record<string, unknown>,
  validatedStages: Record<string, unknown>[],
): T {
  if (cursor === null || typeof cursor !== "object") return cursor;
  const c = cursor as unknown as CursorRecord;
  const stages = [...validatedStages];
  overrideCursorMethod(c, "addStage", (original) => function (this: unknown, stage: unknown) {
    const [safeStage] = assertSafeAggregatePipeline([stage as Record<string, unknown>]);
    // The driver's own checks run first; the stage it appends lands on a
    // discarded copy of the pipeline.
    const result = original.call(this, safeStage);
    stages.push(safeStage);
    return result;
  });
  overrideCursorMethod(c, "clone", (original) => function (this: unknown) {
    return guardAggregationCursor(original.call(this), tenantMatch, stages);
  });
  if ("pipeline" in c) {
    Object.defineProperty(c, "pipeline", {
      configurable: false,
      enumerable: true,
      get: () => [tenantMatch(), ...assertSafeAggregatePipeline(stages)],
    });
  }
  return cursor;
}

/**
 * Shared-collection adapter: all tenants share the same collections,
 * isolated by a `tenant_id` field injected via Proxy.
 */
export class MongoSharedAdapter implements MongoAdapter {
  private readonly db: DatabaseLike;

  constructor(options: MongoSharedAdapterOptions) {
    this.db = options.client.db(options.databaseName);
  }

  /** Returns a tenant-scoped collection proxy that injects tenant_id into all operations. */
  scopedCollection(tenantId: string, collectionName: string): CollectionLike {
    const collection = this.db.collection(collectionName);
    return createTenantScopedCollection(collection, tenantId);
  }

  async purgeTenantData(tenantId: string): Promise<PurgeResult> {
    assertTenantId(tenantId);
    // A view cannot be written, and the server owns the system collections.
    const collections = (await this.db.listCollections().toArray()).filter(
      (col) => col.type !== "view" && !col.name.startsWith("system."),
    );
    const results = await Promise.allSettled(
      collections.map(async (col) => {
        try {
          const result = await this.db.collection(col.name).deleteMany({ tenant_id: tenantId });
          return { collection: col.name, deletedCount: result.deletedCount };
        } catch (error) {
          throw { collection: col.name, error };
        }
      }),
    );
    return aggregatePurgeResults(results);
  }

  getStats(): AdapterStats {
    return { strategy: "shared" };
  }
}
