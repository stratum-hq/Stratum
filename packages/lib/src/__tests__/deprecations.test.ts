import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import * as auditService from "../services/audit-service.js";
import * as eventService from "../services/event-service.js";
import * as tenantService from "../services/tenant-service.js";
import { Stratum } from "../stratum.js";
import { noopLogger } from "../logger.js";

vi.mock("../services/audit-service.js");
vi.mock("../services/event-service.js");
vi.mock("../services/tenant-service.js");

const pool = {} as pg.Pool;
const AUDIT = { actor_id: "a", actor_type: "system" } as const;

let emitWarning: ReturnType<typeof vi.spyOn>;
const codes = () => emitWarning.mock.calls.map((call) => (call[1] as { code: string }).code);
const clearRegistry = () => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
};

function create(options: Partial<ConstructorParameters<typeof Stratum>[0]> = {}) {
  return new Stratum({ pool, adminPool: {} as pg.Pool, logger: noopLogger, ...options });
}

beforeEach(() => {
  clearRegistry();
  vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "");
  vi.mocked(eventService.emitEvent).mockResolvedValue(undefined);
  emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
});
afterEach(() => {
  emitWarning.mockRestore();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("new Stratum() without adminPool", () => {
  it("warns one time for two instances", () => {
    new Stratum({ pool, logger: noopLogger });
    new Stratum({ pool, logger: noopLogger });
    expect(codes()).toEqual(["STRATUM_NO_ADMIN_POOL"]);
  });
});

describe("allowLegacyKeyHashes not set", () => {
  it("warns one time for two instances when the HMAC secret exists", () => {
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "s".repeat(32));
    create();
    create({ allowLegacyKeyHashes: undefined });
    expect(codes()).toEqual(["STRATUM_LEGACY_KEY_HASHES_DEFAULT"]);
    expect(emitWarning.mock.calls[0][0]).not.toContain("s".repeat(32));
  });

  it.each([true, false])("does not warn when the option is %s", (allowLegacyKeyHashes) => {
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "s".repeat(32));
    create({ allowLegacyKeyHashes });
    expect(codes()).toEqual([]);
  });

  it("does not warn without the HMAC secret", () => {
    create();
    expect(codes()).toEqual([]);
  });
});

describe("deleteTenant", () => {
  it("warns one time for two calls", async () => {
    const stratum = create();
    await stratum.deleteTenant("t-1");
    await stratum.deleteTenant("t-2");
    expect(codes()).toEqual(["STRATUM_DELETE_TENANT"]);
  });

  it("has an internal form that deletes, emits tenant.deleted, audits and does not warn", async () => {
    await create().archiveTenantAsDeleted("t-1", AUDIT);
    expect(codes()).toEqual([]);
    expect(tenantService.deleteTenant).toHaveBeenCalledWith(expect.anything(), "t-1");
    expect(eventService.emitEvent).toHaveBeenCalledWith(
      expect.anything(), "tenant.deleted", "t-1", { tenant_id: "t-1" },
    );
    expect(auditService.createAuditEntry).toHaveBeenCalledWith(
      expect.anything(), AUDIT, "tenant.deleted", "tenant", "t-1", "t-1",
    );
  });
});

describe("Node.js below 22.12", () => {
  const versions = Object.getOwnPropertyDescriptor(process, "versions")!;
  afterEach(() => Object.defineProperty(process, "versions", versions));

  it("warns one time when two copies of the package load", async () => {
    Object.defineProperty(process, "versions", {
      ...versions,
      value: { ...process.versions, node: "20.11.0" },
    });
    vi.resetModules();
    await import("../index.js");
    vi.resetModules();
    await import("../index.js");
    expect(codes()).toEqual(["STRATUM_NODE_VERSION"]);
  });
});
