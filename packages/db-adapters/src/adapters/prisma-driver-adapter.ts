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

/** The members of a Prisma client that sets `search_path` for raw statements. */
interface SearchPathClient {
  $extends(extension: unknown): unknown;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<number>;
  $transaction(work: unknown, options?: unknown): Promise<unknown>;
}

interface Operation {
  model?: string;
  args: unknown;
  query(args: unknown): PromiseLike<unknown>;
  /** Prisma sets `transaction` when the operation runs in a transaction. */
  __internalParams?: { transaction?: unknown };
}

/**
 * Returns the client with `search_path` set to the schema for raw statements.
 * Prisma qualifies the tables of model queries itself, but not of raw SQL.
 *
 * The client sets `search_path` inside the transaction of the statement, and
 * PostgreSQL removes it at the end of that transaction. So the value has
 * precedence over the settings of the URL, the role and PGOPTIONS, and it stays
 * with its statement through a pooler in transaction mode.
 *
 * A raw statement outside `$transaction` gets a transaction of its own. Model
 * queries do not change.
 */
export function withSearchPath<C>(client: C, schema: string): C {
  const base = client as unknown as SearchPathClient;
  // `search_path` folds an unquoted name to lower case.
  const searchPath = /^[a-z_][a-z0-9_]*$/.test(schema) ? schema : `"${schema.replace(/"/g, '""')}"`;
  const setSearchPath = (on: Pick<SearchPathClient, "$executeRaw">) =>
    on.$executeRaw`SELECT set_config('search_path', ${searchPath}, true)`;

  return base.$extends({
    client: {
      // `this` is the client of the call. It keeps the extensions that the
      // application adds, so they also apply inside the transaction.
      async $transaction(this: unknown, work: unknown, options?: unknown): Promise<unknown> {
        if (typeof work === "function") {
          return base.$transaction.call(
            this,
            async (tx: SearchPathClient) => {
              await setSearchPath(tx);
              return (work as (tx: SearchPathClient) => unknown)(tx);
            },
            options,
          );
        }
        const [, ...results] = (await base.$transaction.call(
          this,
          [setSearchPath(base), ...(work as unknown[])],
          options,
        )) as unknown[];
        return results;
      },
    },
    query: {
      async $allOperations({ model, args, query, __internalParams }: Operation): Promise<unknown> {
        // A transaction of this client already has the setting.
        if (model || __internalParams?.transaction) return query(args);
        const [, result] = (await base.$transaction([setSearchPath(base), query(args)])) as unknown[];
        return result;
      },
    },
  }) as C;
}
