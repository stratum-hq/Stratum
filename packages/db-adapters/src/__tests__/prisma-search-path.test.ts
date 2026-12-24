import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { withSearchPath } from "../adapters/prisma-driver-adapter.js";
import { DatabasePrismaAdapter } from "../adapters/database-prisma.js";
import { SchemaPrismaAdapter } from "../adapters/schema-prisma.js";
import type { DatabasePoolManager } from "../database/pool-manager.js";

const SET = 'SET LOCAL search_path TO "tenant_acme"';

interface Query {
  sql: string;
}

/** A driver adapter that records the statements and the end of each transaction. */
function driver(fail?: string | string[], usePhantomQuery = false, pgClient = false) {
  const log: string[] = [];
  const failure = new Error("statement failed");
  const run = async (where: string, { sql }: Query) => {
    log.push(`${where}: ${sql}`);
    if ([fail].flat().includes(sql)) throw failure;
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
        // A transaction of PrismaPg holds its pg client.
        ...(pgClient && { client: { release: (destroy: boolean) => void log.push(`client released: ${destroy}`) } }),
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

  it("throws the error of a failed COMMIT, and releases the connection after a ROLLBACK", async () => {
    const { log, failure, factory } = driver("COMMIT");
    const connection = await connect(factory).connect();
    await expect(connection.executeRaw({ sql: "SELECT 1" })).rejects.toBe(failure);
    expect(log.slice(-3)).toEqual(["tx: COMMIT", "tx: ROLLBACK", "release after rollback"]);
  });

  it.each([
    ["COMMIT", "COMMIT"],
    ["ROLLBACK", ["SELECT 1", "ROLLBACK"]],
  ])("closes the pg client when %s fails", async (last, fail) => {
    const { log, failure, factory } = driver(fail, false, true);
    const connection = await connect(factory).connect();
    await expect(connection.queryRaw({ sql: "SELECT 1" })).rejects.toBe(failure);
    expect(log.slice(-2)).toEqual([`tx: ${last}`, "client released: true"]);
  });

  it("closes the pg client when SET and ROLLBACK fail", async () => {
    const { log, failure, factory } = driver([SET, "ROLLBACK"], false, true);
    await expect((await connect(factory).connect()).startTransaction()).rejects.toBe(failure);
    expect(log.slice(-1)).toEqual(["client released: true"]);
  });

  it("does not release a connection without a pg client when ROLLBACK fails", async () => {
    const { log, failure, factory } = driver(["SELECT 1", "ROLLBACK"]);
    const connection = await connect(factory).connect();
    await expect(connection.queryRaw({ sql: "SELECT 1" })).rejects.toBe(failure);
    expect(log.filter((l) => l.startsWith("release"))).toEqual([]);
  });

  it("adds one error listener to each new client of the pg pool", async () => {
    const pool = new EventEmitter();
    const connection = { client: pool, queryRaw() {}, executeRaw() {}, startTransaction() {} };
    const wrapped = connect({ connect: async () => connection });
    await wrapped.connect();
    await wrapped.connect();
    const client = new EventEmitter();
    pool.emit("connect", client);
    expect(client.listenerCount("error")).toBe(1);
  });

  it("runs the other members of a driver adapter with #private fields", async () => {
    const { factory } = driver();
    class Connection {
      #inner: Awaited<ReturnType<typeof factory.connect>>;
      constructor(inner: Awaited<ReturnType<typeof factory.connect>>) {
        this.#inner = inner;
      }
      queryRaw(q: Query) {
        return this.#inner.queryRaw(q);
      }
      executeRaw(q: Query) {
        return this.#inner.executeRaw(q);
      }
      startTransaction(level?: string) {
        return this.#inner.startTransaction(level);
      }
      executeScript(script: string) {
        return this.#inner.executeScript(script);
      }
      getConnectionInfo() {
        return this.#inner.adapterName;
      }
      dispose() {
        return this.#inner.dispose();
      }
    }
    class Factory {
      #name = "private";
      get provider() {
        return this.#name;
      }
      async connect() {
        return new Connection(await factory.connect());
      }
    }
    const wrapped = withSearchPath(new Factory(), "tenant_acme");
    expect(wrapped.provider).toBe("private");
    const connection = await wrapped.connect();
    await expect(connection.queryRaw({ sql: "SELECT 1" })).resolves.toBe("SELECT 1");
    expect(connection.getConnectionInfo()).toBe("fake");
    await connection.executeScript("SELECT 2");
    await connection.dispose();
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

  // Prisma before 6.6.0 does not call connect(). It calls these methods of the driver adapter.
  it.each(["queryRaw", "executeRaw", "transactionContext"] as const)(
    "refuses %s of a driver adapter without connect()",
    async (method) => {
      const statement = async () => "ran";
      const adapter = { queryRaw: statement, executeRaw: statement, transactionContext: statement };
      await expect(connect(adapter)[method as "queryRaw"]({ sql: "SELECT 1" })).rejects.toThrow(/cannot set search_path/);
    },
  );
});

// Prisma ends its own transactions: it sends COMMIT or ROLLBACK and calls commit() or rollback().
describe("a transaction that Prisma ends", () => {
  const sql = (text: string) => ({ sql: text });
  async function transaction(fail?: string | string[]) {
    const fake = driver(fail, false, true);
    const tx = await (await connect(fake.factory).connect()).startTransaction();
    fake.log.length = 0;
    return { ...fake, tx };
  }

  it.each([
    ["COMMIT", "commit"],
    ["ROLLBACK", "rollback"],
  ] as const)("releases the connection after a %s that succeeds, and sends no other statement", async (text, end) => {
    const { log, tx } = await transaction();
    await tx.executeRaw(sql(text));
    await tx[end]();
    expect(log).toEqual([`tx: ${text}`, `release after ${end}`]);
  });

  // The order of the Prisma 6 query compiler preview.
  it.each([
    ["COMMIT", "commit"],
    ["ROLLBACK", "rollback"],
  ] as const)("sends %s itself when %s() comes first, and not a second time", async (text, end) => {
    const { log, tx } = await transaction();
    await tx[end]();
    await tx.executeRaw(sql(text));
    expect(log).toEqual([`tx: ${text}`, `release after ${end}`]);
  });

  it("closes the pg client when the ROLLBACK of Prisma fails and a second one fails", async () => {
    const { log, failure, tx } = await transaction("ROLLBACK");
    await expect(tx.executeRaw(sql("ROLLBACK"))).rejects.toBe(failure);
    await tx.rollback();
    expect(log).toEqual(["tx: ROLLBACK", "tx: ROLLBACK", "client released: true"]);
  });

  // The Prisma 6 query compiler calls neither commit() nor rollback() after a failed COMMIT.
  it("ends the transaction at once after a failed COMMIT", async () => {
    const { log, failure, tx } = await transaction("COMMIT");
    await expect(tx.executeRaw(sql("COMMIT"))).rejects.toBe(failure);
    expect(log).toEqual(["tx: COMMIT", "tx: ROLLBACK", "release after rollback"]);
    await tx.executeRaw(sql("ROLLBACK"));
    await tx.rollback();
    await expect(tx.queryRaw(sql("SELECT 1"))).rejects.toThrow(/transaction has ended/);
    expect(log).toHaveLength(3);
  });

  it("does not end the transaction for a savepoint statement", async () => {
    const { log, tx } = await transaction();
    await tx.executeRaw(sql("ROLLBACK TO SAVEPOINT prisma_sp_0"));
    await tx.commit();
    expect(log).toEqual(["tx: ROLLBACK TO SAVEPOINT prisma_sp_0", "tx: COMMIT", "release after commit"]);
  });

  it("leaves the transaction of a driver that sends COMMIT itself", async () => {
    const { log, factory } = driver(undefined, true);
    const tx = await (await connect(factory).connect()).startTransaction();
    await tx.commit();
    expect(log.slice(-2)).toEqual([`tx: ${SET}`, "release after commit"]);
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
    expect(adapterOf(base)).not.toHaveProperty("connect");
    expect((adapterOf(`${base}?schema=app`) as { connect?: unknown }).connect).toBeTypeOf("function");
  });
});

describe("extraSearchPath of the Prisma adapters", () => {
  const url = "postgresql://user:pass@db.internal:5432/app";
  type Factory = ReturnType<typeof driver>["factory"];
  class FakePrisma {
    constructor(readonly options: { adapter: Factory }) {}
    async $disconnect() {}
  }
  function fixture() {
    const fake = driver();
    class Adapter {
      constructor() {
        return fake.factory as unknown as Adapter;
      }
    }
    const path = async (client: FakePrisma) => {
      await (await client.options.adapter.connect()).startTransaction();
      return fake.log.at(-1);
    };
    return { Adapter, path };
  }

  it("searches the extra schemas after the tenant schema", async () => {
    const { Adapter, path } = fixture();
    const adapter = new SchemaPrismaAdapter(FakePrisma, url, {
      driverAdapter: Adapter,
      extraSearchPath: ["public", "extensions"],
    });
    await expect(path(adapter.getClient("acme"))).resolves.toBe(`tx: ${SET}, public, extensions`);
  });

  it("searches the extra schemas after the schema of the database URL", async () => {
    const { Adapter, path } = fixture();
    const adapter = new DatabasePrismaAdapter({} as DatabasePoolManager, FakePrisma, `${url}?schema=app`, {
      driverAdapter: Adapter,
      extraSearchPath: ["public"],
    });
    await expect(path(adapter.getClient("acme"))).resolves.toBe('tx: SET LOCAL search_path TO "app", public');
  });

  it("sets no path for a database URL without a schema", () => {
    const { Adapter } = fixture();
    const adapter = new DatabasePrismaAdapter({} as DatabasePoolManager, FakePrisma, url, {
      driverAdapter: Adapter,
      extraSearchPath: ["public"],
    });
    // The driver adapter is not wrapped.
    expect(adapter.getClient("acme").options.adapter).toBeInstanceOf(Object);
    expect(adapter.getClient("acme").options.adapter).not.toHaveProperty("queryRaw");
  });

  it("refuses an entry that is not a plain identifier", () => {
    const { Adapter } = fixture();
    const options = { driverAdapter: Adapter, extraSearchPath: ["public, other"] };
    expect(() => new SchemaPrismaAdapter(FakePrisma, url, options)).toThrow(/schema/i);
    expect(() => new DatabasePrismaAdapter({} as DatabasePoolManager, FakePrisma, url, options)).toThrow(/schema/i);
  });
});
