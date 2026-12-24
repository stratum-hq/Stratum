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
