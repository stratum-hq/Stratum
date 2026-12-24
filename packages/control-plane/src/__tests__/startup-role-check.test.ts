import { describe, it, expect, vi } from "vitest";

/**
 * buildApp() checks the database logins against the role model at startup, and
 * stops without DATABASE_ADMIN_URL.
 */

const state = vi.hoisted(() => ({ initialize: 0, adminPool: undefined as unknown }));

vi.mock("@stratum-hq/lib", () => {
  class Stratum {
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
