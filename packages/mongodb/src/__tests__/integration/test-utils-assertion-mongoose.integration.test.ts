import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose, { Schema } from "mongoose";
import { assertMongoIsolation } from "@stratum-hq/test-utils";
import type { MongoIsolationCollection } from "@stratum-hq/test-utils";
import { runWithTenantContext } from "@stratum-hq/sdk";
import type { ResolvedTenantContext } from "@stratum-hq/core";
import { getTestDbName } from "./setup.js";
import { stratumPlugin } from "../../mongoose-plugin.js";

const MONGODB_URL = process.env.MONGODB_URL || "mongodb://localhost:27017";
const dbName = `${getTestDbName()}_assertion_mongoose`;
let conn: mongoose.Connection;

beforeAll(async () => {
  conn = await mongoose.createConnection(`${MONGODB_URL}/${dbName}`).asPromise();
});

afterAll(async () => {
  await conn.db!.dropDatabase();
  await conn.close();
});

function mongooseAccessor(model: mongoose.Model<Record<string, unknown>>) {
  return (tenantId: string): MongoIsolationCollection => {
    const as = <T>(fn: () => Promise<T>) =>
      runWithTenantContext({ tenant_id: tenantId } as ResolvedTenantContext, fn);
    return {
      insertOne: (doc) => as(() => model.insertMany([doc])),
      findOne: (filter) => as(() => model.findOne(filter).lean().exec()),
      deleteOne: (filter) => as(() => model.deleteOne(filter).exec()),
    };
  };
}

describe("assertMongoIsolation", () => {
  it("passes for a Mongoose model with stratumPlugin", async () => {
    const schema = new Schema<Record<string, unknown>>({}, { strict: false });
    schema.plugin(stratumPlugin as unknown as (s: Schema) => void);
    const model = conn.model<Record<string, unknown>>("Scoped", schema, "iso_mongoose");
    await assertMongoIsolation(mongooseAccessor(model), "tenant-a", "tenant-b");
  });

  it("fails for a Mongoose model without stratumPlugin", async () => {
    const schema = new Schema<Record<string, unknown>>({}, { strict: false });
    const model = conn.model<Record<string, unknown>>("Unscoped", schema, "iso_mongoose_raw");
    await expect(assertMongoIsolation(mongooseAccessor(model), "tenant-a", "tenant-b")).rejects.toThrow(
      /isolation is not enforced/,
    );
  });
});
