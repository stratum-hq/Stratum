// The adapters support Prisma 7. A Prisma 7 client connects through a driver
// adapter, such as PrismaPg from @prisma/adapter-pg, and the driver adapter
// holds the connection string and the schema.
// The types are structural, so this package needs no Prisma dependency.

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
  connect?(): Promise<DriverConnection>;
}

/** Commits or rolls back, and gives the connection back to its pool in each case. */
async function endTransaction(tx: DriverTransaction, sql: "COMMIT" | "ROLLBACK"): Promise<void> {
  try {
    // With a phantom query, the driver sends the statement itself.
    if (!tx.options?.usePhantomQuery) await tx.executeRaw({ sql, args: [], argTypes: [] });
  } finally {
    await (sql === "COMMIT" ? tx.commit() : tx.rollback());
  }
}

/**
 * Returns the driver adapter with `search_path` set to the schema for each
 * statement. Prisma qualifies the tables of model queries itself, but not the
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
export function withSearchPath<A>(driverAdapter: A, schema: string): A {
  const factory = driverAdapter as unknown as DriverFactory;
  const setSearchPath = { sql: `SET LOCAL search_path TO "${schema.replace(/"/g, '""')}"`, args: [], argTypes: [] };

  async function connect(): Promise<DriverConnection> {
    const connection = await factory.connect?.();
    if (
      typeof connection?.queryRaw !== "function" ||
      typeof connection.executeRaw !== "function" ||
      typeof connection.startTransaction !== "function"
    ) {
      await connection?.dispose?.();
      throw new Error(
        "The driverAdapter class cannot set search_path: it needs connect(), which returns " +
          "queryRaw, executeRaw and startTransaction, as PrismaPg from @prisma/adapter-pg does.",
      );
    }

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

    // A derived object keeps each other member of the connection.
    return Object.create(connection, {
      queryRaw: { value: (query: unknown) => inTransaction((tx) => tx.queryRaw(query)) },
      executeRaw: { value: (query: unknown) => inTransaction((tx) => tx.executeRaw(query)) },
      startTransaction: { value: begin },
    }) as DriverConnection;
  }

  return Object.create(factory as object, { connect: { value: connect } }) as A;
}
