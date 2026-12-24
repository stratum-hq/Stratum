// The adapters support Prisma 7. A Prisma 7 client connects through a driver
// adapter, such as PrismaPg from @prisma/adapter-pg, and the driver adapter
// holds the connection string and the schema.
// The types are structural, so this package needs no Prisma dependency.
import { tenantSearchPath } from "../schema/session.js";

/**
 * A driver adapter class with the constructor of PrismaPg from @prisma/adapter-pg:
 * `new PrismaPg(config, { schema })`.
 */
export type PrismaDriverAdapterClass<A> = new (
  config: { connectionString: string },
  options: { schema?: string },
) => A;

/** Options for a Prisma client that connects through a driver adapter. */
export interface PrismaDriverAdapterOptions<A> {
  /** The driver adapter class, for example `PrismaPg` from `@prisma/adapter-pg`. */
  driverAdapter: PrismaDriverAdapterClass<A>;
  /** The maximum number of cached tenant clients. The default is 50. */
  maxClients?: number;
  /**
   * Schemas searched after the tenant schema, for example one holding
   * extension functions or types. Default: none. An unqualified table missing
   * from the tenant schema resolves in these schemas, so list only schemas
   * that hold no tenant data.
   */
  extraSearchPath?: string[];
}

/** A PrismaClient class that takes a driver adapter. */
export type PrismaDriverAdapterClientClass<C, A> = new (options: { adapter: A }) => C;

/** Returns the error for a Prisma client that the adapters cannot use. */
function needsPrisma7(): Error {
  return new Error(
    "This Prisma client has no $extends method. The Prisma adapters of Stratum support Prisma 7 only. " +
      "For Prisma 8, see https://docs.stratum-hq.org/guides/prisma-rls/#prisma-8",
  );
}

/**
 * Throws when the client has no `$extends` method, as a Prisma 8 client has none.
 */
export function assertExtends(client: unknown): void {
  if (typeof (client as { $extends?: unknown } | null | undefined)?.$extends !== "function") {
    throw needsPrisma7();
  }
}

/**
 * Throws when a tenant client cannot come from these constructor arguments.
 * Callers without types can pass the arguments of Prisma 5, 6 or 8 code.
 */
export function assertClientClass(adapterName: string, PrismaClient: unknown, options: unknown): void {
  if (typeof PrismaClient !== "function") throw needsPrisma7();
  if (typeof (options as { driverAdapter?: unknown } | undefined)?.driverAdapter !== "function") {
    throw new Error(
      `${adapterName} needs the driverAdapter option, for example { driverAdapter: PrismaPg } ` +
        "with PrismaPg from @prisma/adapter-pg. The Prisma adapters of Stratum support Prisma 7 only: " +
        "upgrade a Prisma 5 or 6 project first.",
    );
  }
}

/** Returns a new tenant client, or disconnects it and throws when it has no `$extends`. */
export function newPrismaClient<C, A>(PrismaClient: PrismaDriverAdapterClientClass<C, A>, adapter: A): C {
  const client = new PrismaClient({ adapter });
  try {
    assertExtends(client);
  } catch (err) {
    void (client as { $disconnect?: () => Promise<void> }).$disconnect?.().catch(() => {});
    throw err;
  }
  return client;
}

/** The statement methods of a driver connection and of its transactions. */
interface Statements {
  queryRaw(query: unknown): Promise<unknown>;
  executeRaw(query: unknown): Promise<unknown>;
}

/** The members of a driver transaction, as `@prisma/driver-adapter-utils` defines them. */
interface DriverTransaction extends Statements {
  options?: { usePhantomQuery?: boolean };
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

interface DriverConnection extends Statements {
  startTransaction(isolationLevel?: unknown): Promise<DriverTransaction>;
  dispose?(): Promise<void>;
}

interface DriverFactory {
  connect?(): Promise<DriverConnection | undefined>;
}

const noArgs = (sql: string) => ({ sql, args: [], argTypes: [] });

/** Commits or rolls back, and then releases the connection. */
async function endTransaction(tx: DriverTransaction, sql: "COMMIT" | "ROLLBACK"): Promise<void> {
  // With a phantom query, the driver sends the statement itself.
  if (!tx.options?.usePhantomQuery) {
    try {
      await tx.executeRaw(noArgs(sql));
    } catch (err) {
      await discard(tx);
      throw err;
    }
  }
  await (sql === "COMMIT" ? tx.commit() : tx.rollback());
}

/**
 * Gives up the connection of a transaction whose COMMIT or ROLLBACK failed. The
 * transaction can still be open, and the next statement on the connection would
 * commit its work.
 */
async function discard(tx: DriverTransaction): Promise<void> {
  // A transaction of PrismaPg holds its pg client, and release(true) closes it.
  const { client } = tx as { client?: { release?(destroy: boolean): void } };
  if (typeof client?.release === "function") return client.release(true);
  // No other driver adapter has a way to close the connection here. So it goes
  // back only after a ROLLBACK that succeeds. Without one, it stays out of its
  // pool, and the pool has one connection fewer.
  await tx
    .executeRaw(noArgs("ROLLBACK"))
    .then(() => tx.rollback())
    .catch(() => {});
}

/**
 * Returns a transaction for the client of Prisma, which sends COMMIT or ROLLBACK
 * and calls commit() or rollback().
 *
 *   - The connection goes back to its pool only after a COMMIT or ROLLBACK that
 *     succeeds. When none succeeded before commit() or rollback(), or one failed,
 *     the transaction is ended here. Some query engines of Prisma call neither
 *     method after a failed COMMIT.
 *   - A transaction has one end. Some query engines send a second one, for
 *     example when the time limit of a transaction expires while it commits. The
 *     connection can run the transaction of another caller by then, so no later
 *     call reaches it.
 */
function releaseWhenEnded(tx: DriverTransaction): DriverTransaction {
  // With a phantom query, the driver sends the statement itself.
  if (tx.options?.usePhantomQuery) return tx;
  /** Whether the last COMMIT or ROLLBACK of Prisma succeeded. */
  let outcome: Promise<boolean> | undefined;
  let running = false; // that statement has no result yet
  let closed = false; // the release of the connection started

  const release = async (sql: "COMMIT" | "ROLLBACK") => {
    closed = true;
    const succeeded = await outcome;
    if (succeeded) await (sql === "COMMIT" ? tx.commit() : tx.rollback());
    else await endTransaction(tx, succeeded === false ? "ROLLBACK" : sql);
  };
  // After COMMIT or ROLLBACK, a statement would run outside the transaction and its search_path.
  const refuseAfterEnd = () => {
    if (closed || outcome) throw new Error("The transaction has ended.");
  };

  return replaceMembers(tx, {
    queryRaw: async (query: unknown) => {
      refuseAfterEnd();
      return tx.queryRaw(query);
    },
    executeRaw: async (query: unknown) => {
      const { sql } = query as { sql?: string };
      if (sql !== "COMMIT" && sql !== "ROLLBACK") {
        refuseAfterEnd();
        return tx.executeRaw(query);
      }
      // A success, so that a late end does not change what the caller sees.
      if (closed || running) return 0;
      running = true;
      const sent = tx.executeRaw(query);
      outcome = sent.then(
        () => true,
        () => false,
      );
      try {
        return await sent;
      } catch (err) {
        if (!closed) await release("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        running = false;
      }
    },
    commit: async () => {
      if (!closed) await release("COMMIT");
    },
    rollback: async () => {
      if (!closed) await release("ROLLBACK");
    },
  }) as DriverTransaction;
}

const ignoreError = () => {};
const ignoreErrorsOf = (client: { on(event: "error", listener: () => void): void }) => {
  client.on("error", ignoreError);
};

/**
 * Keeps a lost connection from stopping the process. PrismaPg listens for the
 * errors of a new pg client only after some time. The statement on a lost
 * connection still fails with its error.
 */
function listenToNewClients(connection: object): void {
  // A connection of PrismaPg holds its pg pool.
  const { client: pool } = connection as {
    client?: {
      on?(event: "connect", listener: typeof ignoreErrorsOf): void;
      listeners?(event: "connect"): unknown[];
    };
  };
  if (pool?.on && pool.listeners && !pool.listeners("connect").includes(ignoreErrorsOf)) {
    pool.on("connect", ignoreErrorsOf);
  }
}

/**
 * Returns the object with some members replaced. Each other member runs with
 * the original object as `this`, so it can read its #private fields.
 */
function replaceMembers(original: object, members: Record<string, unknown>): object {
  return new Proxy(original, {
    get(target, key) {
      if (Object.hasOwn(members, key)) return members[key as string];
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Returns the driver adapter with `search_path` set to the schema, and then the
 * extra schemas, for each statement. Prisma qualifies the tables of model queries itself, but not the
 * names in raw SQL, in triggers or in functions.
 *
 * The wrapper works on the connection of the driver adapter, below the client
 * of Prisma. So the extensions of the application do not see its statements,
 * and the time limits of Prisma transactions do not apply to it:
 *
 *   - Each transaction of Prisma starts with `SET LOCAL search_path`.
 *   - Each statement outside a transaction runs in a transaction of the driver
 *     with the same `SET LOCAL`.
 *
 * PostgreSQL removes the value at the end of the transaction. So it has
 * precedence over the settings of the URL, the role and PGOPTIONS, and it stays
 * with its statement through a pooler in transaction mode.
 *
 * The other members of the driver adapter do not change. The first connection
 * fails when the driver adapter has not the members that the wrapper needs.
 */
export function withSearchPath<A>(driverAdapter: A, schema: string, extraSearchPath?: string[]): A {
  const factory = driverAdapter as unknown as DriverFactory;
  const searchPath = tenantSearchPath(`"${schema.replace(/"/g, '""')}"`, extraSearchPath);
  const setSearchPath = noArgs(`SET LOCAL search_path TO ${searchPath}`);
  const unsupported =
    "The driverAdapter class cannot set search_path: it needs connect(), which returns " +
    "queryRaw, executeRaw and startTransaction, as PrismaPg from @prisma/adapter-pg does.";

  async function connect(): Promise<DriverConnection> {
    const connection = await factory.connect?.();
    if (
      typeof connection?.queryRaw !== "function" ||
      typeof connection.executeRaw !== "function" ||
      typeof connection.startTransaction !== "function"
    ) {
      await connection?.dispose?.();
      throw new Error(unsupported);
    }
    listenToNewClients(connection);

    const begin = async (isolationLevel?: unknown): Promise<DriverTransaction> => {
      const tx = await connection.startTransaction(isolationLevel);
      try {
        await tx.executeRaw(setSearchPath);
      } catch (err) {
        // The caller needs the error of SET, not an error of ROLLBACK.
        await endTransaction(tx, "ROLLBACK").catch(() => {});
        throw err;
      }
      return tx;
    };

    const inTransaction = async <T>(statement: (tx: DriverTransaction) => Promise<T>): Promise<T> => {
      const tx = await begin();
      let result: T;
      try {
        result = await statement(tx);
      } catch (err) {
        await endTransaction(tx, "ROLLBACK").catch(() => {});
        throw err;
      }
      await endTransaction(tx, "COMMIT");
      return result;
    };

    return replaceMembers(connection, {
      queryRaw: (query: unknown) => inTransaction((tx) => tx.queryRaw(query)),
      executeRaw: (query: unknown) => inTransaction((tx) => tx.executeRaw(query)),
      startTransaction: async (isolationLevel?: unknown) => releaseWhenEnded(await begin(isolationLevel)),
    }) as DriverConnection;
  }

  return replaceMembers(factory as object, { connect }) as A;
}
