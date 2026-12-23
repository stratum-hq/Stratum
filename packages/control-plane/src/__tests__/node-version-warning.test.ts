import { afterEach, describe, expect, it, vi } from "vitest";

const versions = Object.getOwnPropertyDescriptor(process, "versions")!;

afterEach(() => {
  Object.defineProperty(process, "versions", versions);
  vi.restoreAllMocks();
});

describe("Node.js below 22.12", () => {
  it("warns one time when the control plane loads", async () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("stratum.emitted-warnings")];
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    Object.defineProperty(process, "versions", {
      ...versions,
      value: { ...process.versions, node: "20.11.0" },
    });
    await import("../app.js");
    const codes = emitWarning.mock.calls.map((call) => (call[1] as { code?: string } | undefined)?.code);
    expect(codes.filter((code) => code === "STRATUM_NODE_VERSION")).toHaveLength(1);
  });
});
