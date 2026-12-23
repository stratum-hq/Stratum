import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTenantScopedCollection } from "../adapters/shared.js";
import type { CollectionLike } from "../types.js";

function createMockCollection(): CollectionLike {
  return {
    find: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
    findOne: vi.fn().mockResolvedValue(null),
    insertOne: vi.fn().mockResolvedValue({ insertedId: "id1" }),
    insertMany: vi.fn().mockResolvedValue({ insertedIds: { 0: "id1" } }),
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
    updateMany: vi.fn().mockResolvedValue({ modifiedCount: 2 }),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    deleteMany: vi.fn().mockResolvedValue({ deletedCount: 5 }),
    aggregate: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue([]) }),
    countDocuments: vi.fn().mockResolvedValue(10),
    distinct: vi.fn().mockResolvedValue(["a", "b"]),
    bulkWrite: vi.fn().mockResolvedValue({}),
    createIndex: vi.fn().mockResolvedValue("index_name"),
  };
}

describe("createTenantScopedCollection", () => {
  let mock: CollectionLike;
  let scoped: CollectionLike;
  const tenantId = "tenant_abc";

  beforeEach(() => {
    mock = createMockCollection();
    scoped = createTenantScopedCollection(mock, tenantId);
  });

  describe("a filter that names another tenant", () => {
    it("throws for find and $and alike, without calling the collection", () => {
      expect(() => scoped.find({ tenant_id: "other" })).toThrow(/conflicts with the tenant context/);
      expect(() => scoped.find({ $and: [{ tenant_id: "other" }] })).toThrow(/conflicts with the tenant context/);
      expect(() =>
        scoped.bulkWrite([{ deleteMany: { filter: { $or: [{ tenant_id: "other" }] } } }]),
      ).toThrow(/conflicts with the tenant context/);
      expect(mock.find).not.toHaveBeenCalled();
      expect(mock.bulkWrite).not.toHaveBeenCalled();
    });

    it("keeps the top-level tenant_id next to $expr, $where and $elemMatch", () => {
      const filters: Record<string, unknown>[] = [
        { $expr: { $eq: ["$tenant_id", "other"] } },
        { $where: "this.tenant_id === 'other'" },
        { items: { $elemMatch: { tenant_id: "other" } } },
        { $or: [{ $expr: { $ne: ["$tenant_id", tenantId] } }] },
      ];
      for (const filter of filters) {
        scoped.find(filter);
        expect(mock.find).toHaveBeenLastCalledWith({ ...filter, tenant_id: tenantId }, undefined);
      }
    });

    it("passes the context's own tenant_id through", () => {
      scoped.find({ $and: [{ tenant_id: tenantId }] });
      expect(mock.find).toHaveBeenCalledWith(
        { $and: [{ tenant_id: tenantId }], tenant_id: tenantId },
        undefined,
      );
    });
  });

  describe("tenant_id injection", () => {
    it("injects tenant_id into find filter", () => {
      scoped.find({ status: "active" });
      expect(mock.find).toHaveBeenCalledWith(
        { status: "active", tenant_id: tenantId },
        undefined,
      );
    });

    it("injects tenant_id into find with no filter", () => {
      scoped.find();
      expect(mock.find).toHaveBeenCalledWith(
        { tenant_id: tenantId },
        undefined,
      );
    });

    it("injects tenant_id into findOne filter", () => {
      scoped.findOne({ name: "test" });
      expect(mock.findOne).toHaveBeenCalledWith({
        name: "test",
        tenant_id: tenantId,
      }, undefined);
    });

    it("injects tenant_id into insertOne document", () => {
      scoped.insertOne({ name: "item" });
      expect(mock.insertOne).toHaveBeenCalledWith({
        name: "item",
        tenant_id: tenantId,
      }, undefined);
    });

    it("injects tenant_id into insertMany documents", () => {
      scoped.insertMany([{ name: "a" }, { name: "b" }]);
      expect(mock.insertMany).toHaveBeenCalledWith([
        { name: "a", tenant_id: tenantId },
        { name: "b", tenant_id: tenantId },
      ], undefined);
    });

    it("injects tenant_id into updateOne filter", () => {
      scoped.updateOne({ _id: "1" }, { $set: { name: "x" } });
      expect(mock.updateOne).toHaveBeenCalledWith(
        { _id: "1", tenant_id: tenantId },
        { $set: { name: "x" } },
        undefined,
      );
    });

    it("injects tenant_id into updateMany filter", () => {
      scoped.updateMany({ status: "old" }, { $set: { status: "new" } });
      expect(mock.updateMany).toHaveBeenCalledWith(
        { status: "old", tenant_id: tenantId },
        { $set: { status: "new" } },
        undefined,
      );
    });

    it("injects tenant_id into deleteOne filter", () => {
      scoped.deleteOne({ _id: "1" });
      expect(mock.deleteOne).toHaveBeenCalledWith({
        _id: "1",
        tenant_id: tenantId,
      }, undefined);
    });

    it("injects tenant_id into deleteMany filter", () => {
      scoped.deleteMany({ archived: true });
      expect(mock.deleteMany).toHaveBeenCalledWith({
        archived: true,
        tenant_id: tenantId,
      }, undefined);
    });

    it("prepends $match stage in aggregate", () => {
      scoped.aggregate([{ $group: { _id: "$status" } }]);
      expect(mock.aggregate).toHaveBeenCalledWith([
        { $match: { tenant_id: tenantId } },
        { $group: { _id: "$status" } },
      ], undefined);
    });

    it("injects tenant_id into countDocuments filter", () => {
      scoped.countDocuments({ active: true });
      expect(mock.countDocuments).toHaveBeenCalledWith({
        active: true,
        tenant_id: tenantId,
      }, undefined);
    });

    it("injects tenant_id into distinct filter", () => {
      scoped.distinct("category", { active: true });
      expect(mock.distinct).toHaveBeenCalledWith("category", {
        active: true,
        tenant_id: tenantId,
      }, undefined);
    });

    it("injects tenant_id into bulkWrite operations", () => {
      scoped.bulkWrite([
        { insertOne: { document: { name: "a" } } },
        { updateOne: { filter: { _id: "1" }, update: { $set: { x: 1 } } } },
      ]);
      expect(mock.bulkWrite).toHaveBeenCalledWith([
        { insertOne: { document: { name: "a", tenant_id: tenantId } } },
        {
          updateOne: {
            filter: { _id: "1", tenant_id: tenantId },
            update: { $set: { x: 1 } },
          },
        },
      ], undefined);
    });

    it("passes createIndex through without modification", () => {
      scoped.createIndex({ name: 1 }, { unique: true });
      expect(mock.createIndex).toHaveBeenCalledWith({ name: 1 }, { unique: true });
    });
  });

  describe("options", () => {
    it("escapes the tenant ID in the condition for a collation", () => {
      const options = { collation: { locale: "en" } };
      createTenantScopedCollection(mock, "a.b+c").deleteMany({}, options);
      expect(mock.deleteMany).toHaveBeenCalledWith(
        { tenant_id: { $eq: "a.b+c", $regex: "^a\\.b\\+c\\z" } },
        options,
      );
    });

    it("passes a copy, so later caller mutation has no effect", () => {
      const options: Record<string, unknown> = { allowDiskUse: true };
      scoped.aggregate([], options);
      options.out = "copy";
      expect(mock.aggregate).toHaveBeenCalledWith([{ $match: { tenant_id: tenantId } }], { allowDiskUse: true });
    });
  });

  describe("fail-closed behavior", () => {
    it("throws for unknown methods", () => {
      const proxy = scoped as unknown as Record<string, () => void>;
      expect(() => proxy.drop()).toThrow(
        "Method 'drop' is not supported on tenant-scoped collections",
      );
    });

    it("throws for rename method", () => {
      const proxy = scoped as unknown as Record<string, () => void>;
      expect(() => proxy.rename()).toThrow(
        "Method 'rename' is not supported on tenant-scoped collections",
      );
    });
  });

  describe("aggregate validation", () => {
    it("rejects blocked stages nested inside $facet", () => {
      expect(() =>
        scoped.aggregate([{ $facet: { x: [{ $lookup: { from: "other", pipeline: [], as: "o" } }] } }]),
      ).toThrow("Aggregate stage '$lookup' is blocked");
      expect(mock.aggregate).not.toHaveBeenCalled();
    });

    it("rejects blocked stages nested inside $lookup sub-pipelines", () => {
      expect(() =>
        scoped.aggregate([{ $lookup: { from: "x", pipeline: [{ $unionWith: { coll: "y" } }], as: "o" } }]),
      ).toThrow("is blocked");
    });

    it("passes a copy of the pipeline so later caller mutation has no effect", () => {
      const facet: Record<string, unknown[]> = { x: [] };
      scoped.aggregate([{ $facet: facet }]);
      facet.x.push({ $unionWith: { coll: "y" } });
      expect(mock.aggregate).toHaveBeenCalledWith([
        { $match: { tenant_id: tenantId } },
        { $facet: { x: [] } },
      ], undefined);
    });
  });

  describe("update sanitization", () => {
    it("strips tenant_id from $setOnInsert and other operators", () => {
      scoped.updateOne({}, { $setOnInsert: { tenant_id: "other", a: 1 }, $push: { tenant_id: "x" } });
      expect(mock.updateOne).toHaveBeenCalledWith(
        { tenant_id: tenantId },
        { $setOnInsert: { a: 1 }, $push: {} },
        undefined,
      );
    });

    it("strips a top-level tenant_id even when operators are present", () => {
      scoped.updateMany({}, { tenant_id: "other", "tenant_id.x": 1, $set: { a: 1 } });
      expect(mock.updateMany).toHaveBeenCalledWith({ tenant_id: tenantId }, { $set: { a: 1 } }, undefined);
    });

    it("rejects $rename onto tenant_id", () => {
      expect(() => scoped.updateOne({}, { $rename: { note: "tenant_id" } })).toThrow("tenant_id");
      expect(mock.updateOne).not.toHaveBeenCalled();
    });

    it("rejects pipeline-style updates", () => {
      expect(() => scoped.updateOne({}, [{ $set: { a: 1 } }] as unknown as Record<string, unknown>)).toThrow(
        "Pipeline-style updates",
      );
    });
  });

  describe("bulkWrite validation", () => {
    it("injects tenant_id into the legacy insertOne shape", () => {
      scoped.bulkWrite([{ insertOne: { name: "a", tenant_id: "other" } }]);
      expect(mock.bulkWrite).toHaveBeenCalledWith([
        { insertOne: { document: { name: "a", tenant_id: tenantId } } },
      ], undefined);
    });

    it("rejects unknown operation types", () => {
      expect(() => scoped.bulkWrite([{ insertMany: { documents: [] } }])).toThrow("not supported");
    });

    it("rejects filter-bearing operations without a filter", () => {
      expect(() => scoped.bulkWrite([{ deleteMany: {} }])).toThrow("requires a filter");
    });
  });

  describe("tenantId validation", () => {
    it("throws for null tenantId", () => {
      expect(() =>
        createTenantScopedCollection(mock, null as unknown as string),
      ).toThrow("Invalid tenantId");
    });

    it("throws for undefined tenantId", () => {
      expect(() =>
        createTenantScopedCollection(mock, undefined as unknown as string),
      ).toThrow("Invalid tenantId");
    });

    it("throws for empty string tenantId", () => {
      expect(() => createTenantScopedCollection(mock, "")).toThrow(
        "Invalid tenantId",
      );
    });
  });
});
