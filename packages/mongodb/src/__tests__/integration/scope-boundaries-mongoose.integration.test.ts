import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { once } from "node:events";
import mongoose, { Schema, type Model } from "mongoose";
import { runWithTenantContext } from "@stratum-hq/sdk";
import type { ResolvedTenantContext } from "@stratum-hq/core";
import { getTestDbName } from "./setup.js";
import { stratumPlugin } from "../../mongoose-plugin.js";

const MONGODB_URL = process.env.MONGODB_URL || "mongodb://localhost:27017";
const dbName = `${getTestDbName()}_scope_boundaries_mongoose`;

function as<T>(tenantId: string, fn: () => T): T {
  return runWithTenantContext({ tenant_id: tenantId } as ResolvedTenantContext, fn);
}

interface Order {
  name: string;
  tenant_id: string;
}

describe("stratumPlugin watch() and aggregate (real Mongoose)", () => {
  let conn: mongoose.Connection;
  let OrderModel: Model<Order>;

  beforeAll(async () => {
    conn = await mongoose.createConnection(`${MONGODB_URL}/${dbName}`).asPromise();
    const schema = new Schema<Order>({ name: String });
    schema.plugin(stratumPlugin as unknown as (s: Schema) => void);
    OrderModel = conn.model<Order>("Order", schema, "orders");
  });

  afterAll(async () => {
    await conn.db!.dropDatabase();
    await conn.close();
  });

  beforeEach(async () => {
    await conn.db!.collection("orders").deleteMany({});
    await conn.db!.collection("customers").deleteMany({});
    await conn.db!.collection("orders").insertMany([
      { name: "a-order", tenant_id: "tenant-a" },
      { name: "b-order", tenant_id: "tenant-b" },
    ]);
    await conn.db!.collection("customers").insertOne({ name: "b-customer", tenant_id: "tenant-b" });
  });

  // The test server is a standalone mongod, which has no change streams. The
  // test therefore captures the pipeline that real Mongoose hands to the
  // driver's Collection.watch() and checks the tenant filter is its first stage.
  async function capturedWatch(
    tenantId: string,
    pipeline?: unknown[],
  ): Promise<{ pipeline: unknown[]; options: Record<string, unknown> }> {
    const watch = vi.spyOn(OrderModel.collection, "watch");
    try {
      const stream = as(tenantId, () => OrderModel.watch(pipeline as never));
      stream.on("error", () => {});
      await vi.waitFor(() => expect(watch).toHaveBeenCalled());
      await stream.close();
      const [passedPipeline, options] = watch.mock.calls[0] as unknown as [unknown[], Record<string, unknown>];
      return { pipeline: passedPipeline, options };
    } finally {
      watch.mockRestore();
    }
  }

  it("watch() streams only the current tenant's documents", async () => {
    const { pipeline, options } = await capturedWatch("tenant-a");
    expect(pipeline[0]).toEqual({ $match: { "fullDocument.tenant_id": "tenant-a" } });
    expect(options.fullDocument).toBe("updateLookup");
  });

  it("watch() keeps the tenant filter ahead of the caller's stages", async () => {
    const { pipeline } = await capturedWatch("tenant-a", [{ $match: { operationType: "insert" } }]);
    expect(pipeline).toEqual([
      { $match: { "fullDocument.tenant_id": "tenant-a" } },
      { $match: { operationType: "insert" } },
    ]);
  });

  it("watch() refuses to start without a tenant context", () => {
    expect(() => OrderModel.watch()).toThrow();
  });

  it("aggregate re-checks a pipeline edited after it was built", async () => {
    const agg = OrderModel.aggregate([]);
    agg.pipeline().push({ $lookup: { from: "customers", pipeline: [], as: "all" } });
    await expect(as("tenant-a", () => agg.exec())).rejects.toThrow(/blocked/);
  });

  it("aggregate on a discriminator model can run more than once", async () => {
    const Special = OrderModel.discriminator("P2Special", new Schema({ extra: String }));
    await conn.db!.collection("orders").insertMany([
      { name: "a-special", __t: "P2Special", tenant_id: "tenant-a" },
      { name: "b-special", __t: "P2Special", tenant_id: "tenant-b" },
    ]);
    const agg = Special.aggregate([{ $project: { _id: 0, name: 1 } }]);
    const first = await as("tenant-a", () => agg.exec());
    const second = await as("tenant-a", () => agg.exec());
    expect(first).toEqual([{ name: "a-special" }]);
    expect(second).toEqual([{ name: "a-special" }]);
  });

  it("stratumPlugin refuses a schema that already defines a watch() static", () => {
    const schema = new Schema({ name: String });
    schema.static("watch", function () {
      return null;
    });
    expect(() => schema.plugin(stratumPlugin as unknown as (s: Schema) => void)).toThrow(/watch/);
  });

  it("aggregate cursor does not run a stage pushed onto the driver cursor's pipeline", async () => {
    let seen: string[] | "rejected";
    try {
      const cursor = as("tenant-a", () => OrderModel.aggregate([]).cursor());
      const [driverCursor] = (await once(cursor, "cursor")) as [{ pipeline: unknown[] }];
      driverCursor.pipeline.push({ $lookup: { from: "customers", pipeline: [], as: "all" } });
      const docs: Array<{ all?: Array<{ name: string }> }> = [];
      for await (const doc of cursor) docs.push(doc as { all?: Array<{ name: string }> });
      seen = docs.flatMap((d) => (d.all ?? []).map((x) => x.name));
    } catch {
      seen = "rejected";
    }
    expect(seen === "rejected" || !seen.includes("b-customer")).toBe(true);
  });
});
