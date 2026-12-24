import { describe, it, expect } from "vitest";
import { withSearchPath } from "../adapters/prisma-driver-adapter.js";
import { DatabasePrismaAdapter } from "../adapters/database-prisma.js";
import type { DatabasePoolManager } from "../database/pool-manager.js";

const SET = 'SET LOCAL search_path TO "tenant_acme"';

interface Query {
  sql: string;
}

/** A driver adapter that records the statements and the end of each transaction. */
function driver(fail?: string, usePhantomQuery = false) {
  const log: string[] = [];
  const failure = new Error("statement failed");
  const run = async (where: string, { sql }: Query) => {
    log.push(`${where}: ${sql}`);
    if (sql === fail) throw failure;
    return sql;
  };
  const connection = {
    adapterName: "fake",
    queryRaw: (q: Query) => run("autocommit", q),
    executeRaw: (q: Query) => run("autocommit", q),
    executeScript: async (script: string) => void log.push(`script: ${script}`),
    dispose: async () => void log.push("dispose"),
    startTransaction: async (isolationLevel?: string) => {
      log.push(`start ${isolationLevel ?? "default"}`);
      return {
        options: { usePhantomQuery },
        queryRaw: (q: Query) => run("tx", q),
        executeRaw: (q: Query) => run("tx", q),
        commit: async () => void log.push("release after commit"),
        rollback: async () => void log.push("release after rollback"),
      };
    },
  };
  const factory = { provider: "postgres", connect: async () => connection };
  return { log, failure, factory };
}

const connect = (factory: object) => withSearchPath(factory, "tenant_acme") as ReturnType<typeof driver>["factory"];

describe("withSearchPath", () => {
  it.each(["queryRaw", "executeRaw"] as const)("runs %s outside a transaction in one that sets search_path", async (method) => {
    const { log, factory } = driver();
    const connection = await connect(factory).connect();
    await expect(connection[method]({ sql: "SELECT 1" })).resolves.toBe("SELECT 1");
    expect(log).toEqual(["start default", `tx: ${SET}`, "tx: SELECT 1", "tx: COMMIT", "release after commit"]);
  });

  it("rolls back a failed statement and throws its error object", async () => {
    const { log, failure, factory } = driver("SELECT nope");
    const connection = await connect(factory).connect();
    await expect(connection.queryRaw({ sql: "SELECT nope" })).rejects.toBe(failure);
    expect(log.slice(-2)).toEqual(["tx: ROLLBACK", "release after rollback"]);
  });

  it("throws the error of a failed COMMIT and releases the connection once", async () => {
    const { log, failure, factory } = driver("COMMIT");
    const connection = await connect(factory).connect();
    await expect(connection.executeRaw({ sql: "SELECT 1" })).rejects.toBe(failure);
    expect(log.slice(-2)).toEqual(["tx: COMMIT", "release after commit"]);
  });

  it("sets search_path on a transaction before it returns it, and keeps the isolation level", async () => {
    const { log, factory } = driver();
    await (await connect(factory).connect()).startTransaction("SERIALIZABLE");
    expect(log).toEqual(["start SERIALIZABLE", `tx: ${SET}`]);
  });

  it("returns no transaction without search_path", async () => {
    const { log, failure, factory } = driver(SET);
    const connection = await connect(factory).connect();
    await expect(connection.startTransaction()).rejects.toBe(failure);
    await expect(connection.queryRaw({ sql: "SELECT 1" })).rejects.toBe(failure);
    expect(log).not.toContain("tx: SELECT 1");
    expect(log.filter((l) => l === "release after rollback")).toHaveLength(2);
  });

  it("sends no COMMIT text when the driver sends it itself", async () => {
    const { log, factory } = driver(undefined, true);
    await (await connect(factory).connect()).queryRaw({ sql: "SELECT 1" });
    expect(log.slice(-2)).toEqual(["tx: SELECT 1", "release after commit"]);
  });

  it("keeps the other members of the driver adapter", async () => {
    const { log, factory } = driver();
    const wrapped = connect(factory);
    expect(wrapped.provider).toBe("postgres");
    const connection = await wrapped.connect();
    expect(connection.adapterName).toBe("fake");
    await connection.executeScript("SELECT 2");
    await connection.dispose();
    expect(log).toEqual(["script: SELECT 2", "dispose"]);
  });

  it.each([
    ["no connect()", {}],
    ["a connection without startTransaction", { connect: async () => ({ queryRaw() {}, executeRaw() {} }) }],
  ])("fails the connection of a driver adapter with %s", async (_name, factory) => {
    await expect(connect(factory).connect()).rejects.toThrow(/cannot set search_path/);
  });
});

describe("the driver adapter of a database client", () => {
  class FakeDriverAdapter {
    constructor(readonly config: { connectionString: string }) {}
  }
  class FakePrisma {
    constructor(readonly options: { adapter: FakeDriverAdapter }) {}
    $extends() {
      return this;
    }
    async $disconnect() {}
  }
  const adapterOf = (url: string) =>
    new DatabasePrismaAdapter({} as DatabasePoolManager, FakePrisma, url, {
      driverAdapter: FakeDriverAdapter,
    }).getClient("acme").options.adapter;

  it("is wrapped only when the base URL names a schema", () => {
    const base = "postgresql://user:pass@db.internal:5432/app";
    expect(adapterOf(base)).toBeInstanceOf(FakeDriverAdapter);
    expect(Object.hasOwn(adapterOf(base), "connect")).toBe(false);
    expect(Object.hasOwn(adapterOf(`${base}?schema=app`), "connect")).toBe(true);
  });
});
