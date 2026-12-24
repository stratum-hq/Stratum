import { describe, it, expect } from "vitest";
import { SchemaPrismaAdapter } from "../adapters/schema-prisma.js";

const BASE = "postgresql://user:pass@db.internal:5432/app?sslmode=require";

// A Prisma 7 client takes a driver adapter,
// such as PrismaPg from @prisma/adapter-pg, which holds the connection settings.
class FakeDriverAdapter {
  constructor(
    readonly config: { connectionString: string },
    readonly options: { schema?: string },
  ) {}
}

class FakePrisma7 {
  static made: FakePrisma7[] = [];
  disconnected = false;
  constructor(readonly options: { adapter: FakeDriverAdapter }) {
    FakePrisma7.made.push(this);
  }
  $extends() {
    return this;
  }
  async $disconnect() {
    this.disconnected = true;
  }
}

function make7(maxClients?: number) {
  FakePrisma7.made = [];
  return new SchemaPrismaAdapter(FakePrisma7, BASE, {
    driverAdapter: FakeDriverAdapter,
    maxClients,
  });
}

describe("SchemaPrismaAdapter", () => {
  it("gives the driver adapter the tenant schema and passes no datasources option", () => {
    const client = make7().getClient("acme");
    expect(client.options).not.toHaveProperty("datasources");
    expect(client.options.adapter.options.schema).toBe("tenant_acme");
    expect(client.options.adapter.config.connectionString).toBe(BASE);
  });

  it("gives each tenant a different schema", () => {
    const adapter = make7();
    expect(adapter.getClient("tenant_a").options.adapter.options.schema).toBe("tenant_tenant_a");
    expect(adapter.getClient("tenant_b").options.adapter.options.schema).toBe("tenant_tenant_b");
  });

  it("rejects an invalid slug before it creates a client", () => {
    expect(() => make7().getClient("x&schema=public")).toThrow();
    expect(FakePrisma7.made).toHaveLength(0);
  });

  it("caches clients up to a bound and disconnects the least recently used", () => {
    const adapter = make7(2);
    const a = adapter.getClient("tenant_a");
    const b = adapter.getClient("tenant_b");
    expect(adapter.getClient("tenant_a")).toBe(a);
    adapter.getClient("tenant_c");
    expect(b.disconnected).toBe(true);
    expect(a.disconnected).toBe(false);
    expect(FakePrisma7.made).toHaveLength(3);
  });

  it("disconnects every cached client", async () => {
    const adapter = make7();
    const a = adapter.getClient("tenant_a");
    const b = adapter.getClient("tenant_b");
    await adapter.disconnectAll();
    expect(a.disconnected && b.disconnected).toBe(true);
  });
});

describe("a client class that throws", () => {
  it("keeps the constructor error unchanged", () => {
    class Rejecting {
      constructor() {
        throw new Error("Invalid datasource URL");
      }
      async $disconnect() {}
    }
    const adapter = new SchemaPrismaAdapter(Rejecting, BASE, { driverAdapter: FakeDriverAdapter });
    expect(() => adapter.getClient("acme")).toThrow("Invalid datasource URL");
  });
});
