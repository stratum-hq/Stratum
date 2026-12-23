import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { MongoClient, type ClientSession } from "mongodb";
import { MongoSharedAdapter } from "../../adapters/shared.js";
import type { CollectionLike } from "../../types.js";
import { getTestClient, getTestDbName, cleanupTestClient } from "./setup.js";

const dbName = `${getTestDbName()}_options`;

describe("options of the scoped collection's methods", () => {
  let client: MongoClient;
  let orders: CollectionLike;
  const raw = () => client.db(dbName).collection("orders");

  beforeAll(async () => {
    client = await getTestClient();
    orders = new MongoSharedAdapter({ client, databaseName: dbName }).scopedCollection("acme", "orders");
  });

  beforeEach(async () => {
    await raw().deleteMany({});
    await raw().insertMany([
      { name: "a1", tenant_id: "acme" },
      { name: "a2", tenant_id: "acme" },
      { name: "other", tenant_id: "ACME" },
    ]);
  });

  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await cleanupTestClient();
  });

  it("applies the options of read methods", async () => {
    expect(await orders.findOne({}, { projection: { _id: 0, name: 1 }, sort: { name: -1 } })).toEqual({ name: "a2" });
    expect(await orders.countDocuments({}, { limit: 1 })).toBe(1);
    expect(await orders.aggregate([{ $project: { _id: 0, v: "$$v" } }], { let: { v: 7 } }).toArray()).toEqual([
      { v: 7 },
      { v: 7 },
    ]);
  });

  it("matches only the tenant's own ID, whatever the options say", async () => {
    const options = { collation: { locale: "en", strength: 2 } };

    expect(await orders.findOne({ name: "OTHER" }, options)).toBeNull();
    expect(await orders.findOne({ name: "A1" }, options)).toMatchObject({ name: "a1" });
    expect(await orders.countDocuments({}, options)).toBe(2);
    expect(await orders.distinct("name", {}, options)).toEqual(["a1", "a2"]);
    expect(await orders.aggregate([], options).toArray()).toHaveLength(2);
    await orders.deleteOne({ name: "other" }, options);
    await orders.deleteMany({}, options);

    expect((await raw().find().toArray()).map((d) => d.name)).toEqual(["other"]);
  });

  // Case and punctuation do not count under this collation, so "acme" equals "ACME".
  const LOOSE = { locale: "en", strength: 1 as const, alternate: "shifted" as const };
  const names = (docs: Record<string, unknown>[]) => docs.map((d) => d.name).sort();

  it("keeps find and its cursor on the tenant's own ID under a collation", async () => {
    type Cursor = {
      collation(c: unknown): Cursor;
      clone(): Cursor;
      count(o?: unknown): Promise<number>;
      filter(f: unknown): Cursor;
      toArray(): Promise<Record<string, unknown>[]>;
    };
    const find = (options?: unknown) => orders.find({}, options) as unknown as Cursor;

    expect(names(await find({ collation: LOOSE }).toArray())).toEqual(["a1", "a2"]);
    expect(names(await find().collation(LOOSE).toArray())).toEqual(["a1", "a2"]);
    expect(names(await find().collation(LOOSE).clone().toArray())).toEqual(["a1", "a2"]);
    expect(names(await find().filter({}).collation(LOOSE).toArray())).toEqual(["a1", "a2"]);
    expect(await find().count({ collation: LOOSE })).toBe(2);
  });

  it("keeps updates and bulkWrite on the tenant's own ID under a collation", async () => {
    const collation = LOOSE;
    await orders.updateOne({ name: "other" }, { $set: { hit: 1 } }, { collation });
    await orders.updateMany({}, { $set: { hit: 1 } }, { collation });
    await orders.bulkWrite([
      { updateMany: { filter: {}, update: { $set: { hit: 1 } }, collation } },
      { replaceOne: { filter: { name: "other" }, replacement: { name: "replaced" }, collation } },
      { deleteMany: { filter: { name: "other" }, collation } },
    ]);

    expect(await raw().findOne({ tenant_id: "ACME" }, { projection: { _id: 0 } })).toEqual({ name: "other", tenant_id: "ACME" });
    expect(await raw().countDocuments({ tenant_id: "acme", hit: 1 })).toBe(2);
  });

  it("upserts under a collation into the tenant", async () => {
    await orders.updateOne({ name: "new" }, { $set: { x: 1 } }, { collation: LOOSE, upsert: true });
    expect(await raw().findOne({ name: "new" })).toMatchObject({ tenant_id: "acme", x: 1 });
  });

  it("refuses the out option, which writes to another collection", async () => {
    const options = { out: "copy" };
    expect(() => orders.aggregate([], options)).toThrow(/'out'/);
    expect(() => orders.countDocuments({}, options)).toThrow(/'out'/);
    expect(await client.db(dbName).listCollections({ name: "copy" }).toArray()).toEqual([]);
  });
});

// Transactions need a replica set, and the default test server is a standalone
// mongod. These tests run only when MONGODB_RS_URL names a replica set.
const RS_URL = process.env.MONGODB_RS_URL;

if (!RS_URL) {
  console.warn("collection-options: MONGODB_RS_URL is not set, so the transaction tests are skipped.");
}

describe.skipIf(!RS_URL)("write methods of the scoped collection in a transaction", () => {
  let client: MongoClient;
  let orders: CollectionLike;
  const names = async () =>
    (await client.db(dbName).collection("orders").find().sort({ name: 1 }).toArray()).map((d) => d.name);

  beforeAll(async () => {
    client = await new MongoClient(RS_URL!).connect();
    orders = new MongoSharedAdapter({ client, databaseName: dbName }).scopedCollection("acme", "orders");
  });

  beforeEach(async () => {
    await client.db(dbName).collection("orders").deleteMany({});
    await orders.insertOne({ name: "seed" });
  });

  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await client.close();
  });

  const writes: Array<[string, (options: { session: ClientSession }) => Promise<unknown>]> = [
    ["insertOne", (o) => orders.insertOne({ name: "new" }, o)],
    ["insertMany", (o) => orders.insertMany([{ name: "new" }], o)],
    ["updateOne", (o) => orders.updateOne({ name: "new" }, { $set: { x: 1 } }, { ...o, upsert: true })],
    ["updateMany", (o) => orders.updateMany({ name: "seed" }, { $set: { name: "new" } }, o)],
    ["deleteOne", (o) => orders.deleteOne({ name: "seed" }, o)],
    ["deleteMany", (o) => orders.deleteMany({}, o)],
    ["bulkWrite", (o) => orders.bulkWrite([{ insertOne: { document: { name: "new" } } }], o)],
  ];

  for (const [method, write] of writes) {
    it(`an aborted transaction undoes ${method}`, async () => {
      const session = client.startSession();
      try {
        session.startTransaction();
        await write({ session });
        await session.abortTransaction();
      } finally {
        await session.endSession();
      }
      expect(await names()).toEqual(["seed"]);
    });
  }

  it("reads see the writes of their own transaction", async () => {
    const session = client.startSession();
    try {
      session.startTransaction();
      await orders.insertOne({ name: "new" }, { session });
      expect(await orders.findOne({ name: "new" }, { session })).toMatchObject({ tenant_id: "acme" });
      expect(await orders.countDocuments({}, { session })).toBe(2);
      expect(await orders.distinct("name", {}, { session })).toEqual(["new", "seed"]);
      expect(await orders.aggregate([], { session }).toArray()).toHaveLength(2);
      await session.abortTransaction();
    } finally {
      await session.endSession();
    }
  });
});
