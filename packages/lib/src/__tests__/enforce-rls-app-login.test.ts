import { describe, expect, it, vi, beforeEach } from "vitest";
import type pg from "pg";

vi.mock("../migrate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../migrate.js")>()),
  migrate: vi.fn().mockResolvedValue(undefined),
}));

import { migrate } from "../migrate.js";
import { Stratum } from "../stratum.js";
import { noopLogger } from "../logger.js";

/** A pool of one login. It answers the two questions about its role, and no other. */
function poolOf(login: string, bypass = false) {
  const query = vi.fn(async (sql: string) => {
    if (sql === "SELECT current_user::text AS me") return { rows: [{ me: login }] };
    if (sql.includes("rolbypassrls AS bypass")) return { rows: [{ role: login, bypass }] };
    return { rows: [] };
  });
  const pool = { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) } as unknown as pg.Pool;
  return { pool, query };
}

beforeEach(() => {
  vi.mocked(migrate).mockClear();
});

describe.each([true, false])("enforceRls checks the application login, with autoMigrate %s", (autoMigrate) => {
  function initialize(bypass: boolean, enforceRls = true) {
    const app = poolOf("app", bypass);
    const stratum = new Stratum({
      pool: app.pool,
      adminPool: poolOf("admin").pool,
      autoMigrate,
      enforceRls,
      logger: noopLogger,
    });
    return { app, done: stratum.initialize() };
  }

  it("refuses a login with BYPASSRLS", async () => {
    await expect(initialize(true).done).rejects.toThrow(/"app" has BYPASSRLS/);
  });

  it("starts with a login without BYPASSRLS", async () => {
    await expect(initialize(false).done).resolves.toBeUndefined();
  });

  it("starts without enforceRls", async () => {
    await expect(initialize(true, false).done).resolves.toBeUndefined();
  });
});

describe("enforceRls with autoMigrate", () => {
  it("checks the application login after the migration", async () => {
    const app = poolOf("app");
    await new Stratum({
      pool: app.pool,
      adminPool: poolOf("admin").pool,
      autoMigrate: true,
      enforceRls: true,
      logger: noopLogger,
    }).initialize();

    const check = app.query.mock.calls.findIndex((call) => String(call[0]).includes("rolbypassrls AS bypass"));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(app.query.mock.invocationCallOrder[check]).toBeGreaterThan(vi.mocked(migrate).mock.invocationCallOrder[0]);
  });
});
