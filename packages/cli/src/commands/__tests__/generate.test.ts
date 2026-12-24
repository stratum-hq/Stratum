import { describe, it, expect, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import { generateApiKey, hashApiKey } from "../generate.js";
import { parseArgs } from "../../utils/args.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("hashApiKey", () => {
  it("hashes with HMAC-SHA256 (version 2) when STRATUM_API_KEY_HMAC_SECRET is set", () => {
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "s".repeat(40));
    const expected = crypto.createHmac("sha256", "s".repeat(40)).update("sk_test_abc").digest("hex");
    expect(hashApiKey("sk_test_abc")).toEqual({ keyHash: expected, hashVersion: 2 });
  });

  it("hashes with SHA-256 (version 1) when no HMAC secret is set", () => {
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "");
    const expected = crypto.createHash("sha256").update("sk_test_abc").digest("hex");
    expect(hashApiKey("sk_test_abc")).toEqual({ keyHash: expected, hashVersion: 1 });
  });

  it("refuses an HMAC secret shorter than 32 bytes outside development and test", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "s".repeat(31));
    expect(() => hashApiKey("sk_test_abc")).toThrow(
      "STRATUM_API_KEY_HMAC_SECRET must be at least 32 bytes in production",
    );
  });

  it("counts the HMAC secret length in UTF-8 bytes", () => {
    vi.stubEnv("NODE_ENV", "staging");
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "\u00e9".repeat(16));
    expect(hashApiKey("sk_test_abc").hashVersion).toBe(2);
  });

  it("accepts a 32-byte HMAC secret in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "s".repeat(32));
    expect(hashApiKey("sk_test_abc").hashVersion).toBe(2);
  });

  it.each(["development", "test", ""])("accepts a shorter HMAC secret when NODE_ENV is %j", (nodeEnv) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("STRATUM_API_KEY_HMAC_SECRET", "short");
    expect(hashApiKey("sk_test_abc").hashVersion).toBe(2);
  });
});

// Each command stops before it opens a database connection.
describe("generate api-key refuses to widen a key to every tenant", () => {
  it.each([
    ["--tenant without a value", ["--tenant", "--name", "svc"], /--tenant needs a value/],
    ["an empty --tenant", ["--tenant", "", "--name", "svc"], /--tenant needs a value/],
    ["an empty --tenant=", ["--tenant=", "--name=svc"], /Invalid --tenant/],
    ["a tenant that is not a UUID", ["--tenant=acme"], /Invalid --tenant/],
    ["a mistyped flag", ["--tenent", "7c9e6679-7425-40de-944b-e07fc1f90ae7"], /Unknown option.*--tenent/],
  ])("%s", async (_name, argv, message) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(generateApiKey(parseArgs(["generate", "api-key", ...argv]).flags)).rejects.toThrow(message);
  });
});

describe("generate api-key without an admin login", () => {
  it.each([["no", undefined], ["an empty", ""]])("names DATABASE_ADMIN_URL with %s variable", async (_name, value) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("DATABASE_ADMIN_URL", value);
    await expect(generateApiKey({ name: "svc" })).rejects.toThrow("DATABASE_ADMIN_URL");
  });
});

describe("generate api-key and an unknown option", () => {
  it.each([
    ["a value after a space", "admin-database-url postgres://u:secret@host/db"],
    ["a value after =", "admin-url=postgres://u:secret@host/db"],
  ])("prints only the name of an option with %s", async (_name, flag) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = await generateApiKey({ [flag]: true }).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(error).toBe(`Unknown option for generate api-key: --${flag.split(/[= ]/)[0]}`);
  });
});
