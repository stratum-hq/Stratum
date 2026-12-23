import { describe, it, expect } from "vitest";
import { TenantDomainNameSchema, TenantDomainConflictError, TenantDomainNotFoundError } from "../index.js";

const label63 = "a".repeat(63);
// Four labels and three dots: 253 characters.
const name253 = [label63, label63, label63, "a".repeat(61)].join(".");

describe("TenantDomainNameSchema", () => {
  it.each(["acme.com", "0x7f.acme.com", "acme.0xg", "portal.acme.com", "a.io", "1acme.example", "xn--bcher-kva.example", "a-b.example.com", `${label63}.com`, name253])(
    "accepts %s",
    (name) => {
      expect(TenantDomainNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each([
    ["an empty string", ""],
    ["one label", "localhost"],
    ["an upper-case letter", "Acme.com"],
    ["a final dot", "acme.com."],
    ["an empty label", "acme..com"],
    ["a label that starts with a hyphen", "-acme.com"],
    ["a label that ends with a hyphen", "acme-.com"],
    ["an underscore", "a_b.com"],
    ["a label of 64 characters", `${"a".repeat(64)}.com`],
    ["a name of 254 characters", `${name253}a`],
    ["an IPv4 address", "192.168.0.1"],
    ["an IPv4 address in hexadecimal notation", "0x7f.0x0.0x0.0x1"],
    ["a hexadecimal last label", "acme.0x"],
    ["an IPv6 address", "::1"],
    ["a wildcard", "*.acme.com"],
    ["a port", "acme.com:443"],
    ["a path", "acme.com/login"],
    ["a scheme", "https://acme.com"],
    ["a space", "acme .com"],
    ["a final line break", "acme.com\n"],
    ["a character outside ASCII", "bücher.example"],
  ])("refuses %s", (_what, name) => {
    expect(TenantDomainNameSchema.safeParse(name).success).toBe(false);
  });
});

describe("the errors of tenant domains", () => {
  it("TenantDomainConflictError has the status 409 and names the domain", () => {
    const err = new TenantDomainConflictError("acme.com");
    expect(err.statusCode).toBe(409);
    expect(err.message).toContain("acme.com");
  });

  it("TenantDomainNotFoundError has the status 404 and names the domain", () => {
    const err = new TenantDomainNotFoundError("acme.com");
    expect(err.statusCode).toBe(404);
    expect(err.message).toContain("acme.com");
  });
});
