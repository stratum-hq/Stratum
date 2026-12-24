import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import { health } from "../health.js";
import {
  connectDb,
  checkBypassRLS,
  checkStratumTables,
  scanTables,
  has1xSchema,
} from "../../utils/db.js";
import { setupChecks } from "../doctor.js";

// The checks that health shares with doctor need a server.
vi.mock("../doctor.js", () => ({
  setupChecks: vi.fn(() => Promise.resolve([])),
  checkSchema: vi.fn(() => Promise.resolve({ status: "fail", label: "Schema tables", summary: "No Stratum tables found" })),
}));
vi.mock("../../utils/db.js", () => ({
  connectDb: vi.fn(),
  connectAdminDb: vi.fn(() => Promise.resolve(undefined)),
  controlRoleFlag: vi.fn(() => undefined),
  checkBypassRLS: vi.fn(),
  checkStratumTables: vi.fn(),
  scanTables: vi.fn(),
  loginSchemaWarning: vi.fn(() => Promise.resolve(null)),
  findStratumSchema: vi.fn(() => Promise.resolve(null)),
  getAdminConnectionString: vi.fn(() => undefined),
  getConnectionString: vi.fn(() => "postgres://app@localhost/db"),
  has1xSchema: vi.fn(() => Promise.resolve(false)),
  checkedSchemas: vi.fn(() => Promise.resolve(["public"])),
  SCHEMA_1X_MESSAGE: "1.x schema: upgrade guide",
}));

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

function fakePool(version = "16.4") {
  return {
    query: vi.fn(() => Promise.resolve({ rows: [{ server_version: version }] })),
    end: vi.fn(() => Promise.resolve()),
  };
}

describe("health exit code", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitError(code ?? 0);
    }) as never);
    (checkBypassRLS as Mock).mockResolvedValue(false);
    (checkStratumTables as Mock).mockResolvedValue(true);
    (scanTables as Mock).mockResolvedValue([]);
  });

  afterEach(() => {
    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("returns normally when every check passes", async () => {
    const pool = fakePool();
    (connectDb as Mock).mockResolvedValue(pool);

    await health({});

    expect(exitSpy).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("returns normally when there are only warnings", async () => {
    (connectDb as Mock).mockResolvedValue(fakePool());
    (setupChecks as Mock).mockResolvedValueOnce([{ status: "warn", label: "Stratum policies", summary: "extra" }]);
    (scanTables as Mock).mockResolvedValue([
      { table_name: "orders", has_tenant_id: false, rls_enabled: false, rls_forced: false, has_policy: false },
    ]);

    await health({});

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["a check that doctor fails", () => (setupChecks as Mock).mockResolvedValueOnce([
      { status: "fail", label: "App role", summary: "1 problem(s) with the application login" },
    ])],
    ["a database without the Stratum schema", () => (checkStratumTables as Mock).mockResolvedValue(false)],
  ])("exits 1 for %s", async (_name, arrange) => {
    (connectDb as Mock).mockResolvedValue(fakePool());
    arrange();

    await expect(health({})).rejects.toBeInstanceOf(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("exits 1 on a 1.x schema, names the upgrade guide and lists no table", async () => {
    (connectDb as Mock).mockResolvedValue(fakePool());
    (has1xSchema as Mock).mockResolvedValueOnce(true);

    await expect(health({})).rejects.toBeInstanceOf(ExitError);

    expect(logSpy.mock.calls.flat().join("\n")).toContain("upgrade guide");
    expect(scanTables).not.toHaveBeenCalled();
  });

  it("exits 1 when the role has BYPASSRLS", async () => {
    (connectDb as Mock).mockResolvedValue(fakePool());
    (checkBypassRLS as Mock).mockResolvedValue(true);

    await expect(health({})).rejects.toBeInstanceOf(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("exits 1 when PostgreSQL is older than 16", async () => {
    (connectDb as Mock).mockResolvedValue(fakePool("15.6"));

    await expect(health({})).rejects.toBeInstanceOf(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("exits 1 when the database connection fails", async () => {
    (connectDb as Mock).mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(health({})).rejects.toBeInstanceOf(ExitError);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
