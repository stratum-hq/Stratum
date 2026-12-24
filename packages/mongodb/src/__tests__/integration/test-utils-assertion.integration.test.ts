import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { assertMongoIsolation } from "@stratum-hq/test-utils";
import { getTestClient, getTestDbName, cleanupTestClient } from "./setup.js";
import { MongoSharedAdapter } from "../../adapters/shared.js";
import { MongoCollectionAdapter } from "../../adapters/collection.js";
import type { MongoClient } from "mongodb";
import type { MongoClientLike } from "../../types.js";

const dbName = `${getTestDbName()}_assertion`;
let client: MongoClient;

beforeAll(async () => {
  client = await getTestClient();
});

afterAll(async () => {
  await client.db(dbName).dropDatabase();
  await cleanupTestClient();
});

describe("assertMongoIsolation", () => {
  it("passes for the shared-collection adapter", async () => {
    const adapter = new MongoSharedAdapter({ client: client as unknown as MongoClientLike, databaseName: dbName });
    await assertMongoIsolation((t) => adapter.scopedCollection(t, "iso"), "tenant-a", "tenant-b", {
      strategy: "SHARED_COLLECTION",
    });
  });

  it("passes for the collection-per-tenant adapter", async () => {
    const adapter = new MongoCollectionAdapter({
      client: client as unknown as MongoClientLike,
      databaseName: dbName,
      baseCollections: ["iso"],
    });
    await assertMongoIsolation((t) => adapter.scopedCollection(t, "iso"), "tenanta", "tenantb", {
      strategy: "COLLECTION_PER_TENANT",
    });
  });

  it("fails when the data path under test does not isolate tenants", async () => {
    const unscoped = () => client.db(dbName).collection("iso_raw");
    await expect(
      assertMongoIsolation(unscoped, "tenant-a", "tenant-b", { strategy: "SHARED_COLLECTION" }),
    ).rejects.toThrow(/isolation is not enforced/);
  });

  it("rejects a raw client instead of an accessor", async () => {
    await expect(
      assertMongoIsolation(client as never, "tenant-a", "tenant-b", { strategy: "SHARED_COLLECTION" }),
    ).rejects.toThrow(TypeError);
  });
});
