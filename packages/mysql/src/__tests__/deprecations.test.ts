import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropTenantView, setTenantSession } from "../index.js";
import type { MysqlConnectionLike, MysqlPoolLike } from "../types.js";

const pool = { query: vi.fn(async () => []) } as unknown as MysqlPoolLike;
const connection = { execute: vi.fn(async () => []) } as unknown as MysqlConnectionLike;

let emitWarning: ReturnType<typeof vi.spyOn>;
const codes = () => emitWarning.mock.calls.map((call) => (call[1] as { code: string }).code);

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
  emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
});
afterEach(() => emitWarning.mockRestore());

describe("deprecation warnings", () => {
  it("warns one time for two calls of dropTenantView", async () => {
    await dropTenantView(pool, "v");
    await dropTenantView(pool, "v");
    expect(codes()).toEqual(["STRATUM_MYSQL_DROP_TENANT_VIEW"]);
  });

  it("warns one time for two calls of setTenantSession", async () => {
    await setTenantSession(connection, "t");
    await setTenantSession(connection, null);
    expect(codes()).toEqual(["STRATUM_MYSQL_SET_TENANT_SESSION"]);
  });
});
