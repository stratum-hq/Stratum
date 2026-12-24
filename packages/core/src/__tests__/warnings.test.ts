import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { warnDeprecated, warnUnsupportedNode } from "../index.js";

const REGISTRY = Symbol.for("stratum.emitted-warnings");

function stubNode(version: string) {
  const emitWarning = vi.fn();
  vi.stubGlobal("process", { versions: { node: version }, emitWarning });
  return emitWarning;
}

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REGISTRY];
});
afterEach(() => vi.unstubAllGlobals());

describe("warnDeprecated", () => {
  it("emits one DeprecationWarning for each code", () => {
    const emitWarning = stubNode("22.12.0");
    warnDeprecated("STRATUM_A", "a is deprecated");
    warnDeprecated("STRATUM_A", "a is deprecated");
    warnDeprecated("STRATUM_B", "b is deprecated");
    expect(emitWarning.mock.calls).toEqual([
      ["a is deprecated", { type: "DeprecationWarning", code: "STRATUM_A" }],
      ["b is deprecated", { type: "DeprecationWarning", code: "STRATUM_B" }],
    ]);
  });

  it("emits one warning when the process loads a second copy of the module", async () => {
    const emitWarning = stubNode("22.12.0");
    warnDeprecated("STRATUM_A", "a is deprecated");
    vi.resetModules();
    const copy = await import("../utils/warnings.js");
    copy.warnDeprecated("STRATUM_A", "a is deprecated");
    expect(emitWarning).toHaveBeenCalledOnce();
  });

  it("does nothing where process does not exist", () => {
    vi.stubGlobal("process", undefined);
    expect(() => warnDeprecated("STRATUM_A", "a is deprecated")).not.toThrow();
    expect(() => warnUnsupportedNode()).not.toThrow();
  });

  it("does nothing where process has no emitWarning", () => {
    vi.stubGlobal("process", { env: {} });
    expect(() => warnDeprecated("STRATUM_A", "a is deprecated")).not.toThrow();
    expect(() => warnUnsupportedNode()).not.toThrow();
  });
});

describe("a process.emitWarning that throws", () => {
  it("does not make the caller fail", () => {
    const emitWarning = stubNode("20.20.2");
    emitWarning.mockImplementation(() => {
      throw new Error("not implemented in this runtime");
    });
    expect(() => warnDeprecated("STRATUM_A", "a is deprecated")).not.toThrow();
    expect(() => warnUnsupportedNode()).not.toThrow();
    expect(emitWarning).toHaveBeenCalledTimes(2);
  });
});

describe("warnUnsupportedNode", () => {
  it.each(["20.20.2", "21.7.3", "22.11.0"])("warns one time on Node.js %s", (version) => {
    const emitWarning = stubNode(version);
    warnUnsupportedNode();
    warnUnsupportedNode();
    expect(emitWarning).toHaveBeenCalledOnce();
    expect(emitWarning.mock.calls[0][1]).toEqual({ type: "Warning", code: "STRATUM_NODE_VERSION" });
    expect(emitWarning.mock.calls[0][0]).toBe(
      `Node.js ${version} is not supported. Stratum requires Node.js 22.12 or later.`,
    );
  });

  it.each(["22.12.0", "23.0.0", "24.1.0"])("does not warn on Node.js %s", (version) => {
    const emitWarning = stubNode(version);
    warnUnsupportedNode();
    expect(emitWarning).not.toHaveBeenCalled();
  });
});
