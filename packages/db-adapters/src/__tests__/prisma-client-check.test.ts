import { describe, it, expect, vi } from "vitest";
import type pg from "pg";
import { DatabasePrismaAdapter, PrismaAdapter, SchemaPrismaAdapter, prismaWithTenant } from "../index.js";
import type { DatabasePoolManager } from "../database/pool-manager.js";

// A Prisma 8 client has no `$extends`, so no adapter can scope its queries.

const pool = {} as pg.Pool;
const poolManager = {} as DatabasePoolManager;
const BASE = "postgresql://user:pass@db.internal:5432/app";
const RECIPE = "https://docs.stratum-hq.org/guides/prisma-rls/#prisma-8";

class DriverAdapter {
  constructor(
    readonly config: { connectionString: string },
    readonly options: { schema?: string },
  ) {}
}

/** Returns the error that the function throws. */
function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("the function did not throw");
}

function expectNeedsPrisma7(run: () => unknown): void {
  const { message } = thrown(run);
  expect(message).toContain("Prisma 7");
  expect(message).toContain(RECIPE);
}

describe("a Prisma client without $extends", () => {
  const client = () => ({ $executeRaw: vi.fn(), $transaction: vi.fn() });

  it.each([
    ["PrismaAdapter.withTenant", (c: never) => new PrismaAdapter(pool).withTenant(c, () => "t")],
    ["prismaWithTenant", (c: never) => prismaWithTenant(c, () => "t", pool)],
  ])("%s refuses it before any query", (_name, scope) => {
    const prisma = client();
    expectNeedsPrisma7(() => scope(prisma as never));
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

const ADAPTERS = [
  [
    "SchemaPrismaAdapter",
    (Client: never, options?: unknown) => new SchemaPrismaAdapter(Client, BASE, options as never),
  ],
  [
    "DatabasePrismaAdapter",
    (Client: never, options?: unknown) => new DatabasePrismaAdapter(poolManager, Client, BASE, options as never),
  ],
] as const;

describe.each(ADAPTERS)("%s", (_name, make) => {
  it("disconnects a client without $extends, refuses it and does not cache it", () => {
    const disconnect = vi.fn(async () => {});
    class WithoutExtends {
      $disconnect = disconnect;
    }
    const adapter = make(WithoutExtends as never, { driverAdapter: DriverAdapter });
    expectNeedsPrisma7(() => adapter.getClient("acme"));
    expectNeedsPrisma7(() => adapter.getClient("acme"));
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it("refuses a client object in place of the client class", () => {
    expectNeedsPrisma7(() => make({} as never, { driverAdapter: DriverAdapter }));
  });

  // Prisma 5 and 6 code gives no options, or the maximum number of clients.
  it.each([undefined, 20])("refuses the third argument %s with an error that names driverAdapter", (options) => {
    const made = vi.fn();
    class Client {
      constructor() {
        made();
      }
    }
    const { message } = thrown(() => make(Client as never, options));
    expect(message).toContain("driverAdapter");
    expect(message).toContain("Prisma 7");
    expect(made).not.toHaveBeenCalled();
  });
});
