import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import { doctor } from "../doctor.js";
import { connectDb, requireAdminDb } from "../../utils/db.js";
import { inspectRoleModel, policyDifferences, schemaIntegrityProblems } from "@stratum-hq/lib";

// The fake pool answers the data checks directly, so the cross-tenant runner
// only passes the pool through.
// The role model and the policy comparison of @stratum-hq/lib need a server.
vi.mock("@stratum-hq/lib", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stratum-hq/lib")>()),
  schemaOfTable: vi.fn(() => Promise.resolve("public")),
  policyDifferences: vi.fn(),
  inspectRoleModel: vi.fn(),
  schemaIntegrityProblems: vi.fn(() => Promise.resolve([])),
}));

// The integration table setup-verdicts runs this check against a database.
vi.mock("../../utils/owner-rights.js", () => ({ ownerRightsObjects: vi.fn().mockResolvedValue([]) }));

vi.mock("../../utils/db.js", async (importOriginal) => ({
  connectDb: vi.fn(),
  requireAdminDb: vi.fn(),
  loginSchemaWarning: vi.fn(() => Promise.resolve(null)),
  findStratumSchema: vi.fn(() => Promise.resolve("public")),
  getConnectionString: vi.fn(() => "postgres://app@localhost/db"),
  getAdminConnectionString: vi.fn(() => "postgres://admin@localhost/db"),
  onStratumSchema: vi.fn((pool: unknown) => Promise.resolve(pool)),
  requireAdminConnectionString: (await importOriginal<typeof import("../../utils/db.js")>())
    .requireAdminConnectionString,
  controlRoleFlag: vi.fn(() => undefined),
  checkedSchemas: vi.fn(() => Promise.resolve(["public"])),
  stratumSchemas: vi.fn(() => Promise.resolve(["public"])),
  SCHEMA_1X_MESSAGE: (await importOriginal<typeof import("../../utils/db.js")>()).SCHEMA_1X_MESSAGE,
  has1xSchema: vi.fn(async (pool: { query: (sql: string) => Promise<{ rows: { found: boolean }[] }> }) =>
    (await pool.query("ancestry_ltree")).rows[0].found,
  ),
  crossTenantRunner: vi.fn((pool: unknown) =>
    Promise.resolve((fn: (client: unknown, schema: string) => unknown) => fn(pool, '"public"')),
  ),
}));

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

const STRATUM_TABLES = [
  "tenants",
  "config_entries",
  "permission_policies",
  "api_keys",
  "webhooks",
  "webhook_events",
  "audit_logs",
];

/**
 * Fake pool that answers each doctor check query. `schemaTables` controls
 * which Stratum tables the schema check finds, and `maxDepth` is the deepest
 * active tenant. Everything else reports a clean, healthy database.
 */
function makeFakePool(schemaTables: string[], maxDepth = 3, versionNum = 170012, schema1x = false, version = "16.9") {
  const pool = {
    query: vi.fn((sql: string) => {
      if (sql.includes("session_user")) {
        return Promise.resolve({ rows: [{ login: "app", role: "app" }] });
      }
      if (sql.includes("ancestry_ltree")) {
        return Promise.resolve({ rows: [{ found: schema1x }] });
      }
      if (sql.includes("SHOW server_version_num")) {
        return Promise.resolve({ rows: [{ server_version_num: String(versionNum) }] });
      }
      if (sql.includes("SHOW server_version")) {
        return Promise.resolve({ rows: [{ server_version: version }] });
      }
      if (sql.includes("pg_tables") && sql.includes("ANY($1)")) {
        return Promise.resolve({ rows: schemaTables.map((t) => ({ tablename: t })) });
      }
      if (sql.includes("MAX(depth)")) {
        return Promise.resolve({ rows: [{ max_depth: String(maxDepth) }] });
      }
      if (sql.includes("depth > $1")) {
        return Promise.resolve({
          rows: [{ id: "deadbeef-0000-0000-0000-000000000000", name: "Deep Tenant", depth: maxDepth }],
        });
      }
      // RLS, policy, index, orphaned-tenant, api-key checks all come back empty
      return Promise.resolve({ rows: [] });
    }),
    end: vi.fn(() => Promise.resolve()),
    // The catalog checks run on a client with the search path pinned.
    connect: vi.fn(() => Promise.resolve({ query: pool.query, release: vi.fn() })),
  };
  return pool;
}

function roleReport(overrides: Record<string, unknown>) {
  return {
    migrated: true,
    hardeningActive: true,
    controlRole: "stratum_control",
    adminIssues: [],
    appIssues: [],
    controlRoleIssues: [],
    controlMembers: [],
    adminLogin: "stratum_admin",
    searchPathIssue: null,
    ...overrides,
  };
}

describe("doctor", () => {
  let adminPool: ReturnType<typeof makeFakePool>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let savedKey: string | undefined;
  let savedDepthWarning: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    adminPool = makeFakePool(STRATUM_TABLES);
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitError(code ?? 0);
    }) as never);
    savedKey = process.env.STRATUM_ENCRYPTION_KEY;
    process.env.STRATUM_ENCRYPTION_KEY = "test-key";
    savedDepthWarning = process.env.STRATUM_DOCTOR_DEPTH_WARNING;
    delete process.env.STRATUM_DOCTOR_DEPTH_WARNING;
    vi.stubEnv("DATABASE_ADMIN_URL", "postgres://admin@localhost/db");
    (requireAdminDb as Mock).mockImplementation(() => Promise.resolve(adminPool));
    (inspectRoleModel as Mock).mockResolvedValue(roleReport({}));
    (policyDifferences as Mock).mockResolvedValue([]);
  });

  /** Uses `pool` for both logins. */
  const useDatabase = (pool: ReturnType<typeof makeFakePool>) => {
    adminPool = pool;
    (connectDb as Mock).mockResolvedValue(pool);
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    logSpy.mockRestore();
    exitSpy.mockRestore();
    if (savedKey === undefined) delete process.env.STRATUM_ENCRYPTION_KEY;
    else process.env.STRATUM_ENCRYPTION_KEY = savedKey;
    if (savedDepthWarning === undefined) delete process.env.STRATUM_DOCTOR_DEPTH_WARNING;
    else process.env.STRATUM_DOCTOR_DEPTH_WARNING = savedDepthWarning;
  });

  const output = () => logSpy.mock.calls.flat().join("\n");
  const treeDepthLine = () =>
    logSpy.mock.calls.flat().find((line) => String(line).includes("Tree depth")) as string;

  it("reports a healthy database and does not exit non-zero", async () => {
    const pool = makeFakePool(STRATUM_TABLES);
    (connectDb as Mock).mockResolvedValue(pool);

    await doctor({});

    const out = output();
    expect(out).toContain("PostgreSQL 16.9");
    expect(out).toContain(`${STRATUM_TABLES.length}/${STRATUM_TABLES.length} tables found`);
    expect(out).toMatch(/\d+ passed/);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  describe("the upgrade to 2.0", () => {
    const COMMAND = "npx @stratum-hq/cli@0.12 doctor --target 2.0";

    it("exits 1 for --target 2.0 and names the command of the 0.12 CLI", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(doctor({ target: "2.0" })).rejects.toMatchObject({ code: 1 });

      expect(errorSpy.mock.calls.flat().join("\n")).toContain(COMMAND);
      expect(connectDb).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("exits 1 on a 1.x schema, names the command of the 0.12 CLI and runs no check", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const pool = makeFakePool(STRATUM_TABLES, 3, 170012, true);
      (connectDb as Mock).mockResolvedValue(pool);

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(errorSpy.mock.calls.flat().join("\n")).toContain(COMMAND);
      expect(logSpy.mock.calls.flat().join("\n")).not.toContain("Schema tables");
      expect(pool.end).toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  describe("a server older than PostgreSQL 16", () => {
    it("fails with the version and reads no schema", async () => {
      const pool = makeFakePool([], 3, 150006, false, "15.6");
      (connectDb as Mock).mockResolvedValue(pool);

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(output()).toContain("PostgreSQL 15.6 (16+ required)");
      expect(output()).toContain("0 passed, 1 failed");
      expect(output()).not.toContain("Schema tables");
      expect(requireAdminDb).not.toHaveBeenCalled();
      expect(pool.end).toHaveBeenCalled();
    });

    it("still names the command of the 0.12 CLI on a 1.x schema", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      (connectDb as Mock).mockResolvedValue(makeFakePool(STRATUM_TABLES, 3, 150006, true, "15.6"));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(errorSpy.mock.calls.flat().join("\n")).toContain("npx @stratum-hq/cli@0.12 doctor --target 2.0");
      errorSpy.mockRestore();
    });
  });

  it("fails and exits 1 when the Stratum schema is missing", async () => {
    const pool = makeFakePool([]); // no Stratum tables
    (connectDb as Mock).mockResolvedValue(pool);

    await expect(doctor({})).rejects.toBeInstanceOf(ExitError);
    expect(output()).toContain("No Stratum tables found");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("reports connectivity failure and exits 1 when the database is unreachable", async () => {
    (connectDb as Mock).mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:5432"));

    await expect(doctor({})).rejects.toBeInstanceOf(ExitError);
    const out = output();
    expect(out).toContain("Connection failed");
    expect(out).toContain("0 passed, 1 failed");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("warns about an unpatched server and does not exit non-zero", async () => {
    useDatabase(makeFakePool(STRATUM_TABLES, 3, 160015));

    await doctor({});

    const line = logSpy.mock.calls.flat().find((l) => String(l).includes("PostgreSQL patch level"));
    expect(line).toContain("⚠");
    expect(line).toContain("PostgreSQL 16.15");
    expect(output()).toContain("0 failed");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("prints no patch level line for a patched server", async () => {
    useDatabase(makeFakePool(STRATUM_TABLES));

    await doctor({});

    expect(output()).not.toContain("PostgreSQL patch level");
  });

  describe("the admin login", () => {
    const line = (label: string) => logSpy.mock.calls.flat().find((l) => String(l).includes(label)) as string;

    it.each([["no", undefined], ["an empty", ""]])(
      "exits 1 with %s DATABASE_ADMIN_URL and names it",
      async (_name, value) => {
        vi.stubEnv("DATABASE_ADMIN_URL", value);
        const pool = makeFakePool(STRATUM_TABLES);
        (connectDb as Mock).mockResolvedValue(pool);

        await expect(doctor({})).rejects.toThrow("DATABASE_ADMIN_URL");

        expect(requireAdminDb).not.toHaveBeenCalled();
        expect(pool.end).toHaveBeenCalled();
      },
    );

    it("names the command of the 0.12 CLI on a 1.x schema without an admin login", async () => {
      vi.stubEnv("DATABASE_ADMIN_URL", "");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      (connectDb as Mock).mockResolvedValue(makeFakePool(STRATUM_TABLES, 3, 170012, true));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(errorSpy.mock.calls.flat().join("\n")).toContain("@stratum-hq/cli@0.12 doctor --target 2.0");
      errorSpy.mockRestore();
    });

    it("fails when the admin login is not a member of the control role", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (inspectRoleModel as Mock).mockResolvedValue(roleReport({ adminIssues: ["not a member"] }));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("Admin role")).toContain("✗");
    });

    it("fails when it cannot check the role model", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (inspectRoleModel as Mock).mockRejectedValue(new Error("permission denied"));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("Control role")).toContain("✗");
    });

    it("fails for a problem of the application login", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (inspectRoleModel as Mock).mockResolvedValue(roleReport({ appIssues: ["can write tenants"] }));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("App role")).toContain("✗");
    });

    it("checks the login and the role of a session that runs as another role", async () => {
      const pool = makeFakePool(STRATUM_TABLES);
      const answer = pool.query.getMockImplementation()!;
      pool.query.mockImplementation((sql: string) =>
        sql.includes("session_user") ? Promise.resolve({ rows: [{ login: "owner", role: "app" }] }) : answer(sql),
      );
      useDatabase(pool);
      (inspectRoleModel as Mock).mockImplementation(({ appRole }: { appRole: string }) =>
        Promise.resolve(roleReport({ appIssues: [`problem of ${appRole}`] })),
      );

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("App role")).toContain("2 problem(s)");
      const printed = logSpy.mock.calls.flat().join("\n");
      expect(printed).toContain("problem of owner");
      expect(printed).toContain("problem of app");
    });

    it("keeps wider attributes of the control role a warning", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (inspectRoleModel as Mock).mockResolvedValue(roleReport({ controlRoleIssues: ["superuser"] }));

      await doctor({});

      expect(line("Control role attributes")).toContain("⚠");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("fails for an object that the migrations did not create", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (schemaIntegrityProblems as Mock).mockResolvedValueOnce(["rule r on tenants"]);

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("Stratum schema integrity")).toContain("✗");
    });
  });

  describe("the policies", () => {
    const line = (label: string) => logSpy.mock.calls.flat().find((l) => String(l).includes(label)) as string;

    const OWN = "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";

    it.each([
      ["fails on a permissive one that does not filter", "PERMISSIVE", ["public"], "true", "✗"],
      ["warns on a permissive one that filters by tenant", "PERMISSIVE", ["public"], OWN, "⚠"],
      ["warns on one for the control role only", "PERMISSIVE", ["stratum_control"], "true", "⚠"],
      ["warns on a restrictive one", "RESTRICTIVE", ["public"], "true", "⚠"],
    ])("%s, for a policy that is not from Stratum", async (_name, permissive, roles, qual, icon) => {
      const pool = makeFakePool(STRATUM_TABLES);
      const answer = pool.query.getMockImplementation()!;
      pool.query.mockImplementation((sql: string) =>
        sql.includes("tablename = ANY($2)")
          ? Promise.resolve({
              rows: [{ tablename: "tenants", policyname: "extra", permissive, cmd: "ALL", qual, with_check: null, roles }],
            })
          : answer(sql),
      );
      useDatabase(pool);
      (policyDifferences as Mock).mockResolvedValue([
        { table: "tenants", policy: "extra", kind: "unknown policy", message: "tenants: policy extra" },
      ]);

      await doctor({}).catch(() => undefined);

      expect(line("Stratum policies")).toContain(icon);
    });

    it.each(["rls", "policy missing", "policy changed", "table missing"])(
      "fails on a Stratum table with the difference %s",
      async (kind) => {
        useDatabase(makeFakePool(STRATUM_TABLES));
        (policyDifferences as Mock).mockResolvedValue([{ table: "tenants", kind, message: "tenants: differs" }]);

        await expect(doctor({})).rejects.toMatchObject({ code: 1 });

        expect(line("Stratum policies")).toContain("✗");
      },
    );

    it("warns about a policy that is not from Stratum", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (policyDifferences as Mock).mockResolvedValue([
        { table: "tenants", kind: "unknown policy", message: "tenants: policy extra is not from Stratum" },
      ]);

      await doctor({});

      expect(line("Stratum policies")).toContain("⚠");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("fails when it cannot compare the Stratum policies", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES));
      (policyDifferences as Mock).mockRejectedValue(new Error("permission denied"));

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("Stratum policies")).toContain("✗");
    });

    it.each([
      ["reads the legacy setting", "(current_setting('app.bypass_rls'::text, true) = 'on'::text)"],
      ["calls the legacy function", "( SELECT public.stratum_legacy_bypass() AS stratum_legacy_bypass)"],
    ])("fails on a policy of the user that %s", async (_name, qual) => {
      const pool = makeFakePool(STRATUM_TABLES);
      const answer = pool.query.getMockImplementation()!;
      pool.query.mockImplementation((sql: string) =>
        sql.includes("GROUP BY schemaname, tablename")
          ? Promise.resolve({
              rows: [
                {
                  table_name: "app.notes",
                  policies: [{ policyname: "old", permissive: "PERMISSIVE", cmd: "ALL", qual, with_check: null }],
                },
              ],
            })
          : answer(sql),
      );
      useDatabase(pool);

      await expect(doctor({})).rejects.toMatchObject({ code: 1 });

      expect(line("Legacy setting policies")).toContain("✗");
      expect(output()).toContain('app.notes: policy "old"');
    });
  });

  describe("tree depth advisory", () => {
    it("passes and reports the maximum depth at or below the warning threshold", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES, 20));

      await doctor({});

      expect(treeDepthLine()).toContain("✓");
      expect(treeDepthLine()).toContain("Max depth: 20 (warning threshold: 20)");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("warns above the default threshold of 20 and does not exit non-zero", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES, 50));

      await doctor({});

      expect(treeDepthLine()).toContain("⚠");
      expect(treeDepthLine()).toContain("Max depth: 50 (warning threshold: 20)");
      expect(output()).toContain("Deep Tenant (deadbeef...): depth 50");
      expect(output()).toContain("0 failed");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("never calls the depth a limit", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES, 50));

      await doctor({});

      expect(output()).not.toMatch(/limit/i);
    });

    it("takes the threshold from the --depth-warning flag", async () => {
      useDatabase(makeFakePool(STRATUM_TABLES, 8));

      await doctor({ "depth-warning": "5" });

      expect(treeDepthLine()).toContain("⚠");
      expect(treeDepthLine()).toContain("Max depth: 8 (warning threshold: 5)");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("takes the threshold from STRATUM_DOCTOR_DEPTH_WARNING", async () => {
      process.env.STRATUM_DOCTOR_DEPTH_WARNING = "30";
      useDatabase(makeFakePool(STRATUM_TABLES, 25));

      await doctor({});

      expect(treeDepthLine()).toContain("✓");
      expect(treeDepthLine()).toContain("Max depth: 25 (warning threshold: 30)");
    });

    it("prefers the --depth-warning flag to STRATUM_DOCTOR_DEPTH_WARNING", async () => {
      process.env.STRATUM_DOCTOR_DEPTH_WARNING = "30";
      useDatabase(makeFakePool(STRATUM_TABLES, 25));

      await doctor({ "depth-warning": "10" });

      expect(treeDepthLine()).toContain("⚠");
      expect(treeDepthLine()).toContain("(warning threshold: 10)");
    });

    it.each([["abc"], ["0"], ["-3"], ["2.5"], [true]])(
      "warns about an invalid threshold %s, uses the default, and does not exit non-zero",
      async (value) => {
        useDatabase(makeFakePool(STRATUM_TABLES, 3));

        await doctor({ "depth-warning": value });

        expect(treeDepthLine()).toContain("⚠");
        expect(treeDepthLine()).toContain("Max depth: 3 (warning threshold: 20)");
        expect(output()).toContain("--depth-warning must be a positive integer");
        expect(exitSpy).not.toHaveBeenCalled();
      },
    );
  });

  describe("encryption key check", () => {
    const names = ["NODE_ENV", "STRATUM_HKDF_SALT"] as const;
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    const GOOD_KEY = "k".repeat(32);
    const GOOD_SALT = "a1".repeat(32);

    afterEach(() => {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    });

    const setEnv = (nodeEnv: string, key: string | undefined, salt: string | undefined) => {
      process.env.NODE_ENV = nodeEnv;
      if (key === undefined) delete process.env.STRATUM_ENCRYPTION_KEY;
      else process.env.STRATUM_ENCRYPTION_KEY = key;
      if (salt === undefined) delete process.env.STRATUM_HKDF_SALT;
      else process.env.STRATUM_HKDF_SALT = salt;
    };
    const keyLine = () =>
      logSpy.mock.calls.flat().find((line) => String(line).includes("Encryption key")) as string;

    it.each([
      ["a key shorter than 32 bytes", "k".repeat(31), GOOD_SALT, /at least 32 bytes/],
      ["the built-in development key", "stratum-dev-key", GOOD_SALT, /built-in development key/],
      ["no key", undefined, GOOD_SALT, /STRATUM_ENCRYPTION_KEY must be set/],
      ["no HKDF salt", GOOD_KEY, undefined, /STRATUM_HKDF_SALT must be set/],
      ["an HKDF salt that is not hex", GOOD_KEY, "not-hex", /STRATUM_HKDF_SALT must be/],
    ])("fails and exits 1 in production with %s", async (_name, key, salt, message) => {
      setEnv("production", key, salt);
      useDatabase(makeFakePool(STRATUM_TABLES));

      await expect(doctor({})).rejects.toBeInstanceOf(ExitError);

      expect(keyLine()).toContain("✗");
      expect(output()).toMatch(message);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("passes in production with a key of at least 32 bytes and a hex salt", async () => {
      setEnv("production", GOOD_KEY, GOOD_SALT);
      useDatabase(makeFakePool(STRATUM_TABLES));

      await doctor({});

      expect(keyLine()).toContain("✓");
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("warns in development without a key, and says the built-in development key is used", async () => {
      setEnv("development", undefined, undefined);
      useDatabase(makeFakePool(STRATUM_TABLES));

      await doctor({});

      expect(keyLine()).toContain("⚠");
      expect(output()).toContain("built-in development key");
      expect(output()).not.toMatch(/not be encrypted/);
      expect(exitSpy).not.toHaveBeenCalled();
    });
  });
});
