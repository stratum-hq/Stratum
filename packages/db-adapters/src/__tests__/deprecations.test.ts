import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import {
  SequelizeAdapter,
  drizzleWithTenant,
  drizzleWithTenantScope,
  sequelizeWithTenantScope,
  withRlsBypass,
  type DrizzleLike,
} from "../index.js";

const pool = {
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
} as unknown as pg.Pool;
const drizzle = {} as DrizzleLike;
const sequelize = {
  query: async () => [],
  transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn({}),
  addHook: () => {},
};

let emitWarning: ReturnType<typeof vi.spyOn>;
const codes = () => emitWarning.mock.calls.map((call) => (call[1] as { code: string }).code);

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
  emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
});
afterEach(() => emitWarning.mockRestore());

describe("deprecation warnings", () => {
  it("warns one time for two calls of withRlsBypass", async () => {
    await withRlsBypass(pool, async () => 1);
    await withRlsBypass(pool, async () => 2);
    expect(codes()).toEqual(["STRATUM_WITH_RLS_BYPASS"]);
  });

  it("warns one time for two calls of drizzleWithTenantScope", () => {
    drizzleWithTenantScope(drizzle, () => "t", pool);
    drizzleWithTenantScope(drizzle, () => "t", pool);
    expect(codes()).toEqual(["STRATUM_DRIZZLE_WITH_TENANT_SCOPE"]);
  });

  it("does not warn for drizzleWithTenant", () => {
    drizzleWithTenant(drizzle, () => "t", pool);
    expect(codes()).toEqual([]);
  });

  it("warns one time for SequelizeAdapter and sequelizeWithTenantScope together", () => {
    new SequelizeAdapter(pool);
    sequelizeWithTenantScope(sequelize, () => "t", pool);
    sequelizeWithTenantScope(sequelize, () => "t", pool);
    expect(codes()).toEqual(["STRATUM_SEQUELIZE_ADAPTER"]);
  });
});
