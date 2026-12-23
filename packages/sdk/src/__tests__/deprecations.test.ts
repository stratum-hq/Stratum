import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StratumClient } from "../client.js";

let emitWarning: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
  emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
});
afterEach(() => {
  emitWarning.mockRestore();
  vi.unstubAllGlobals();
});

describe("deprecation warnings", () => {
  it("warns one time for two calls of deleteTenant", async () => {
    const client = new StratumClient({ controlPlaneUrl: "http://cp.test", apiKey: "k" });
    await client.deleteTenant("t-1");
    await client.deleteTenant("t-2");
    expect(emitWarning.mock.calls.map((call) => (call[1] as { code: string }).code)).toEqual([
      "STRATUM_DELETE_TENANT",
    ]);
  });
});
