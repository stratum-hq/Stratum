import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type { MongoClient } from "mongodb";
import { getTestClient, getTestDbName, cleanupTestClient } from "./setup.js";
import { MongoSharedAdapter } from "../../adapters/shared.js";
import { MongoCollectionAdapter } from "../../adapters/collection.js";
import type { MongoClientLike, CollectionLike } from "../../types.js";

const dbName = `${getTestDbName()}_scope_boundaries`;

let client: MongoClient;

beforeAll(async () => {
  client = await getTestClient();
});

afterAll(async () => {
  await client.db(dbName).dropDatabase();
  await cleanupTestClient();
});

describe("aggregation cursor pipeline (shared-collection proxy)", () => {
  let colA: CollectionLike;

  beforeEach(async () => {
    await client.db(dbName).dropDatabase();
    const adapter = new MongoSharedAdapter({
      client: client as unknown as MongoClientLike,
      databaseName: dbName,
    });
    colA = adapter.scopedCollection("tenant-a", "orders");
    await adapter.scopedCollection("tenant-b", "orders").insertOne({ name: "b-order" });
    await adapter.scopedCollection("tenant-b", "customers").insertOne({ name: "b-customer" });
    await colA.insertOne({ name: "a-order" });
  });

  async function names(run: () => Promise<unknown[]>): Promise<string[] | "rejected"> {
    try {
      const docs = (await run()) as Array<Record<string, unknown>>;
      return docs.flatMap((d) => [
        String(d.name),
        ...((d.all as Array<{ name: string }> | undefined) ?? []).map((x) => x.name),
      ]);
    } catch {
      return "rejected";
    }
  }

  it("keeps the tenant $match when the cursor's pipeline array is edited in place", async () => {
    const result = await names(async () => {
      const cursor = colA.aggregate([]) as unknown as { pipeline: unknown[]; toArray(): Promise<unknown[]> };
      cursor.pipeline.splice(0, cursor.pipeline.length);
      return cursor.toArray();
    });
    expect(result === "rejected" || !result.includes("b-order")).toBe(true);
  });

  it("does not run a blocked stage pushed onto the cursor's pipeline array", async () => {
    const result = await names(async () => {
      const cursor = colA.aggregate([]) as unknown as { pipeline: unknown[]; toArray(): Promise<unknown[]> };
      cursor.pipeline.push({ $lookup: { from: "customers", pipeline: [], as: "all" } });
      return cursor.toArray();
    });
    expect(result === "rejected" || !result.includes("b-customer")).toBe(true);
  });

  it("does not run a blocked stage nested into an already validated stage", async () => {
    let raw: string;
    try {
      const cursor = colA.aggregate([{ $facet: { x: [] } }]) as unknown as {
        pipeline: Array<Record<string, { x: unknown[] }>>;
        toArray(): Promise<unknown[]>;
      };
      cursor.pipeline[1].$facet.x.push({ $lookup: { from: "customers", pipeline: [], as: "all" } });
      raw = JSON.stringify(await cursor.toArray());
    } catch {
      raw = "rejected";
    }
    expect(raw.includes("b-customer")).toBe(false);
  });

  it("keeps the tenant filter when the find cursor's filter object is edited in place", async () => {
    let raw: string;
    try {
      const cursor = colA.find({}) as unknown as {
        cursorFilter: Record<string, unknown>;
        toArray(): Promise<unknown[]>;
      };
      delete cursor.cursorFilter.tenant_id;
      raw = JSON.stringify(await cursor.toArray());
    } catch {
      raw = "rejected";
    }
    expect(raw.includes("b-order")).toBe(false);
  });

  it("still supports builder methods with safe stages", async () => {
    const cursor = colA.aggregate([]) as unknown as {
      project(p: unknown): { toArray(): Promise<Array<{ name: string }>> };
    };
    const docs = await cursor.project({ _id: 0, name: 1 }).toArray();
    expect(docs).toEqual([{ name: "a-order" }]);
  });
});

describe("MongoCollectionAdapter collection names", () => {
  beforeEach(async () => {
    await client.db(dbName).dropDatabase();
  });

  it("never gives two tenants the same collection when base names and slugs overlap", async () => {
    const adapter = new MongoCollectionAdapter({
      client: client as unknown as MongoClientLike,
      databaseName: dbName,
    });

    let corpAcmeOrders: CollectionLike;
    let acmeOrdersCorp: CollectionLike;
    try {
      corpAcmeOrders = adapter.scopedCollection("corp_acme", "orders");
      acmeOrdersCorp = adapter.scopedCollection("acme", "orders_corp");
    } catch {
      // Refusing to derive an ambiguous name is a safe outcome.
      return;
    }

    await corpAcmeOrders.insertOne({ secret: "corp_acme secret" });
    expect(await acmeOrdersCorp.find({}).toArray()).toEqual([]);
  });

  it("refuses to derive a collection name without baseCollections", () => {
    const adapter = new MongoCollectionAdapter({
      client: client as unknown as MongoClientLike,
      databaseName: dbName,
    });
    expect(() => adapter.scopedCollection("acme", "orders")).toThrow(/baseCollections/);
  });
});
