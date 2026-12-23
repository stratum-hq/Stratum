import { describe, it, expect, vi } from "vitest";
import { StratumClient } from "../client.js";

const make = (apiKey: unknown) =>
  new StratumClient({ controlPlaneUrl: "http://127.0.0.1:1", apiKey: apiKey as string });

describe("the apiKey option of StratumClient", () => {
  it.each([
    ["a plain key", "sk_live_your_key"],
    ["a final line break", "secretvalue\n"],
    ["a final CRLF", "secretvalue\r\n"],
    ["a space at the start", " secretvalue"],
    ["a space at the end", "secretvalue "],
    ["a tab at the start", "\tsecretvalue"],
    ["a tab at the end", "secretvalue\t"],
    ["an empty string", ""],
    ["no value", undefined],
  ])("accepts %s", (_name, value) => {
    expect(() => make(value)).not.toThrow();
  });

  it.each([
    ["a line break inside", "secret\nvalue"],
    ["a carriage return inside", "secret\rvalue"],
    ["a character above U+00FF", "secret\u20acvalue"],
  ])("refuses %s, and the error does not contain the value", (_name, value) => {
    let err: unknown;
    try {
      make(value);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TypeError);
    const { message, stack, cause } = err as Error;
    expect(message).toBe("apiKey must be a string that is valid as an HTTP header value");
    expect(cause).toBeUndefined();
    expect(stack).not.toContain("secret");
  });
});

describe("the apiKey option where Headers is not defined", () => {
  it("accepts the value without a check", () => {
    vi.stubGlobal("Headers", undefined);
    try {
      expect(() => make("sk_live_your_key")).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
