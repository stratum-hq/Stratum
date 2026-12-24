import { describe, it, expect } from "vitest";
import { SchemaPrismaAdapter } from "../adapters/schema-prisma.js";
import { DatabasePrismaAdapter } from "../adapters/database-prisma.js";
import type { DatabasePoolManager } from "../database/pool-manager.js";

const BASE = "postgresql://user:pass@db.internal:5432/app";

class FakeDriverAdapter {
  constructor(readonly config: { connectionString: string }) {}
}

type Statement = { sql: string; values: unknown[] } | string;

interface Extension {
  client: { $transaction(this: unknown, work: unknown, options?: unknown): Promise<unknown> };
  query: {
    $allOperations(call: {
      model?: string;
      args: unknown;
      query: (args: unknown) => unknown;
      __internalParams?: { transaction?: unknown };
    }): Promise<unknown>;
  };
}

/** A client that records the transactions that the extension of the adapter opens. */
class FakePrisma {
  extension?: Extension;
  transactions: { work: unknown; options: unknown }[] = [];

  $extends(extension: Extension) {
    this.extension = extension;
    return this;
  }
  $executeRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<Statement> {
    return Promise.resolve({ sql: sql.join("?"), values });
  }
  async $transaction(work: unknown, options?: unknown): Promise<unknown> {
    this.transactions.push({ work, options });
    if (typeof work === "function") return (work as (tx: FakePrisma) => unknown)(this);
    return Promise.all(work as unknown[]);
  }
  async $disconnect() {}
}

const SET = (searchPath: string) => ({
  sql: "SELECT set_config('search_path', ?, true)",
  values: [searchPath],
});

function tenantClient() {
  const adapter = new SchemaPrismaAdapter(FakePrisma, BASE, { driverAdapter: FakeDriverAdapter });
  const client = adapter.getClient("acme");
  // A Prisma client runs the methods of an extension, not its own.
  const { extension } = client;
  if (!extension) throw new Error("the adapter did not extend the client");
  return { client, extension };
}

/** The `$transaction` of a real client is its own method, not the fake base method. */
function transaction(client: FakePrisma, extension: Extension, work: unknown, options?: unknown) {
  return extension.client.$transaction.call(client, work, options);
}

describe("search_path of a tenant client", () => {
  it("runs a raw statement in one transaction that sets search_path first", async () => {
    const { client, extension } = tenantClient();
    const result = await extension.query.$allOperations({ args: "raw", query: async (a) => a });
    expect(result).toBe("raw");
    expect(client.transactions).toHaveLength(1);
    await expect(Promise.all(client.transactions[0].work as unknown[])).resolves.toEqual([
      SET("tenant_acme"),
      "raw",
    ]);
  });

  it("opens no transaction for a model query", async () => {
    const { client, extension } = tenantClient();
    await extension.query.$allOperations({ model: "Order", args: {}, query: async () => [] });
    expect(client.transactions).toHaveLength(0);
  });

  it("opens no transaction for a statement that is in a transaction", async () => {
    const { client, extension } = tenantClient();
    const call = { args: {}, query: async () => 1, __internalParams: { transaction: { kind: "itx" } } };
    await extension.query.$allOperations(call);
    expect(client.transactions).toHaveLength(0);
  });

  it("sets search_path before the array form of $transaction and keeps its results", async () => {
    const { client, extension } = tenantClient();
    const options = { isolationLevel: "Serializable" };
    const results = await transaction(client, extension, ["a", "b"], options);
    expect(results).toEqual(["a", "b"]);
    expect(client.transactions[0].options).toBe(options);
    await expect(Promise.all(client.transactions[0].work as unknown[])).resolves.toEqual([
      SET("tenant_acme"),
      "a",
      "b",
    ]);
  });

  it("sets search_path before the callback of $transaction", async () => {
    const order: unknown[] = [];
    class Ordered extends FakePrisma {
      async $executeRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<Statement> {
        const statement = await super.$executeRaw(sql, ...values);
        order.push(statement);
        return statement;
      }
    }
    const adapter = new SchemaPrismaAdapter(Ordered, BASE, { driverAdapter: FakeDriverAdapter });
    const client = adapter.getClient("acme");
    const result = await transaction(client, client.extension!, async () => order.push("callback"));
    expect(result).toBe(2);
    expect(order).toEqual([SET("tenant_acme"), "callback"]);
  });

  it("quotes a schema name that is not a lowercase identifier", async () => {
    const adapter = new DatabasePrismaAdapter(
      {} as DatabasePoolManager,
      FakePrisma,
      `${BASE}?schema=${encodeURIComponent('My "App"')}`,
      { driverAdapter: FakeDriverAdapter },
    );
    const client = adapter.getClient("acme");
    await client.extension?.query.$allOperations({ args: {}, query: async () => 1 });
    const work = await Promise.all(client.transactions[0].work as unknown[]);
    expect(work[0]).toEqual(SET('"My ""App"""'));
  });

  it("does not extend a database client when the base URL names no schema", () => {
    const adapter = new DatabasePrismaAdapter({} as DatabasePoolManager, FakePrisma, BASE, {
      driverAdapter: FakeDriverAdapter,
    });
    expect(adapter.getClient("acme").extension).toBeUndefined();
  });
});
