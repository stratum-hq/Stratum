import { describe, it, expect, vi } from "vitest";

/**
 * buildApp() checks the database logins against the role model at startup, and
 * stops without DATABASE_ADMIN_URL.
 */

const state = vi.hoisted(() => ({
  initialize: 0,
  adminPool: undefined as unknown,
  options: undefined as { enforceRls?: boolean } | undefined,
}));

vi.mock("@stratum-hq/lib", () => {
  class Stratum {
    constructor(options: { enforceRls?: boolean }) {
      state.options = options;
    }
    async initialize(): Promise<void> {
      state.initialize += 1;
    }
  }
  return { Stratum };
});
// The real getAdminPool() refuses a missing variable.
vi.mock("../db/connection.js", async (importActual) => {
  const actual = await importActual<typeof import("../db/connection.js")>();
  return { ...actual, getPool: () => ({}), getAdminPool: () => state.adminPool ?? actual.getAdminPool() };
});

import { buildApp } from "../app.js";

describe("control-plane startup", () => {
  it("stops without DATABASE_ADMIN_URL", async () => {
    state.adminPool = undefined;
    state.initialize = 0;
    vi.stubEnv("DATABASE_ADMIN_URL", "");
    await expect(buildApp()).rejects.toThrow(/DATABASE_ADMIN_URL/);
    expect(state.initialize).toBe(0);
    vi.unstubAllEnvs();
  });

  it("checks the role model with DATABASE_ADMIN_URL", async () => {
    state.adminPool = {};
    state.initialize = 0;
    const app = await buildApp();
    await app.close();
    expect(state.initialize).toBe(1);
  });
});

describe("RLS enforcement at startup", () => {
  async function enforceRlsFor(nodeEnv: string | undefined): Promise<boolean | undefined> {
    state.adminPool = {};
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("JWT_SECRET", "s".repeat(48));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    const { buildApp: build } = await import("../app.js");
    const app = await build();
    await app.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    return state.options?.enforceRls;
  }

  it("enforces RLS in any non-development, non-test environment", async () => {
    for (const nodeEnv of ["production", "staging", "preview", "qa"]) {
      expect(await enforceRlsFor(nodeEnv)).toBe(true);
    }
  });

  it("does not enforce RLS in development, test, or when NODE_ENV is unset", async () => {
    for (const nodeEnv of ["development", "test", undefined]) {
      expect(await enforceRlsFor(nodeEnv)).toBe(false);
    }
  });
});
