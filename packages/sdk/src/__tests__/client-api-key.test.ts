import { describe, it, expect } from "vitest";
import { StratumClient } from "../client.js";

const make = (apiKey: unknown) =>
  new StratumClient({ controlPlaneUrl: "http://127.0.0.1:1", apiKey: apiKey as string });

describe("the apiKey option of StratumClient", () => {
  it.each(["", "sk_live_your_key", "with space inside", "a\tb", "caf\u00e9"])("accepts %j", (value) => {
    expect(() => make(value)).not.toThrow();
  });

  it.each([
    ["a line break inside", "secret\nvalue"],
    ["a final line break", "secretvalue\n"],
    ["a carriage return", "secret\rvalue"],
    ["a NUL", "secret\0value"],
    ["a control character", "secret\u0001value"],
    ["a DEL", "secret\u007fvalue"],
    ["a character above U+00FF", "secret\u20acvalue"],
    ["a leading space", " secretvalue"],
    ["a trailing tab", "secretvalue\t"],
    ["no value", undefined],
    ["a number", 12345],
    ["an array", ["secretvalue"]],
  ])("refuses %s with a constant message", (_name, value) => {
    let err: unknown;
    try {
      make(value);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe("apiKey must be a string that is valid as an HTTP header value");
  });
});
