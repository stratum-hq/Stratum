import { AsyncLocalStorage } from "node:async_hooks";
import { BaseAdapter } from "../base-adapter.js";
import pg from "pg";
import { assertExtends } from "./prisma-driver-adapter.js";

// Minimal interface for Prisma client operations used here.
// Using a structural type avoids a hard runtime dependency on @prisma/client.
// The members use method syntax on purpose. TypeScript compares method
// parameters bivariantly, so a generated PrismaClient, whose methods take
// narrower argument types, is assignable to this interface.
interface PrismaClientLike {
  $extends(extension: unknown): unknown;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $transaction(queries: unknown[]): Promise<unknown[]>;
}

type TransactionClient = Record<string, unknown> & Pick<PrismaClientLike, "$executeRaw">;
type InteractiveTransaction = (
  fn: (tx: TransactionClient) => Promise<unknown>,
  options?: unknown,
) => Promise<unknown>;

interface Operation {
  model?: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
}

/** Runs an operation of the extended client on an open transaction. */
function runOnTransaction(tx: TransactionClient, { model, operation, args }: Operation): Promise<unknown> {
  type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;
  if (model) {
    const delegate = tx[model.charAt(0).toLowerCase() + model.slice(1)] as Methods;
    return delegate[operation](args);
  }
  // $queryRawUnsafe and $executeRawUnsafe get their arguments as an array.
  return Array.isArray(args) ? (tx as Methods)[operation](...args) : (tx as Methods)[operation](args);
}

/** The time limit for the array form of $transaction. */
const BATCH_TIMEOUT_MS = 60_000;

export class PrismaAdapter extends BaseAdapter {
  constructor(pool: pg.Pool) {
    super(pool);
  }

  withTenant<C extends PrismaClientLike>(prisma: C, contextFn: () => string): C {
    assertExtends(prisma);
    const requireTenantId = (): string => {
      const tenantId = contextFn();
      if (!tenantId) {
        throw new Error("Tenant context is required for database operations.");
      }
      return tenantId;
    };
    /** The open transaction of the array form of $transaction. */
    const batch = new AsyncLocalStorage<TransactionClient>();

    // The per-operation wrapper below opens a transaction of its own, so
    // $transaction runs on the base client with the tenant set once. Without
    // this, every operation would commit alone and survive a rollback.
    const $transaction = (work: unknown, options?: { timeout?: number }): Promise<unknown> => {
      const run = (prisma.$transaction as unknown as InteractiveTransaction).bind(prisma);
      const inTenant = async (fn: (tx: TransactionClient) => Promise<unknown>, txOptions: unknown) => {
        const tenantId = requireTenantId();
        return run(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
          return fn(tx);
        }, txOptions);
      };
      if (typeof work === "function") {
        return inTenant(work as (tx: TransactionClient) => Promise<unknown>, options);
      }
      // A Prisma operation starts when it is awaited, so awaiting each one
      // here makes $allOperations run it on this transaction. An array has no
      // time limit in Prisma, but the callback form defaults to 5 seconds.
      return inTenant(
        (tx) =>
          batch.run(tx, async () => {
            const results: unknown[] = [];
            for (const operation of work as PromiseLike<unknown>[]) results.push(await operation);
            return results;
          }),
        { timeout: BATCH_TIMEOUT_MS, ...options },
      );
    };

    // The extension adds no models or methods, so the extended client has the
    // type of the client it extends.
    return prisma.$extends({
      client: { $transaction },
      query: {
        async $allOperations(call: Operation) {
          const tx = batch.getStore();
          if (tx) return runOnTransaction(tx, call);
          const { args, query } = call;
          const tenantId = requireTenantId();
          // Batch form: Prisma runs both statements in order on one connection
          // inside one transaction. `query(args)` does not inherit an
          // interactive `tx`, so the callback form would run it elsewhere.
          const [, result] = await prisma.$transaction([
            prisma.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`,
            query(args),
          ]);
          return result;
        },
      },
    }) as C;
  }
}

export function withTenant<C extends PrismaClientLike>(
  prisma: C,
  contextFn: () => string,
  pool: pg.Pool,
): C {
  const adapter = new PrismaAdapter(pool);
  return adapter.withTenant(prisma, contextFn);
}
