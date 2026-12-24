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
vi.mock("../db/connection.js", () => ({ getPool: () => ({}), getAdminPool: () => state.adminPool }));

import { buildApp } from "../app.js";

describe("control-plane startup", () => {
  it("stops without DATABASE_ADMIN_URL", async () => {
    state.adminPool = undefined;
    state.initialize = 0;
    await expect(buildApp()).rejects.toThrow(/DATABASE_ADMIN_URL/);
    expect(state.initialize).toBe(0);
  });

  it("checks the role model with DATABASE_ADMIN_URL", async () => {
    state.adminPool = {};
    state.initialize = 0;
    const app = await buildApp();
    await app.close();
    expect(state.initialize).toBe(1);
  });
});
