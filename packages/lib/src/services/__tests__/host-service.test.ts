import { describe, it, expect } from "vitest";
import { ValidationError } from "@stratum-hq/core";
import { parseHost } from "../host-service.js";

const BASE = ["example.app"];
const slug = (value: string) => ({ slug: value });
const domain = (value: string) => ({ domain: value });

describe("parseHost", () => {
  it.each([
    ["acme.example.app", slug("acme")],
    ["Acme-Corp.example.app:443", slug("acme_corp")],
    ["acme.EXAMPLE.app.:8080", slug("acme")],
    ["acme.example.app:", slug("acme")],
    ["Portal.Acme.com:443", domain("portal.acme.com")],
    ["acme.com.", domain("acme.com")],
    // The base domain is only the end of another name.
    ["notexample.app", domain("notexample.app")],
    ["acme.notexample.app", domain("acme.notexample.app")],
    ["example.app.evil.com", domain("example.app.evil.com")],
  ])("reads %j as a lookup", (host, lookup) => {
    expect(parseHost(host, BASE)).toEqual(lookup);
  });

  it.each([
    "example.app",
    "EXAMPLE.APP.:443",
    "a.b.example.app",
    "",
    ".",
    ":443",
    "localhost",
    "192.168.0.1",
    "192.168.0.1:443",
    "0x7f.0x0.0x0.0x1",
    "127.0.0.0X1",
    "[::1]",
    "[::1]:443",
    "::1",
    "acme..example.app",
    "acme.example.app..",
    "-acme.example.app",
    "acme_corp.example.app",
    "acme.example.app/path",
    "user@acme.com",
    "acme.com:port",
    " acme.example.app",
    "*.example.app",
    "\u212Acme.example.app",
    `${"a".repeat(64)}.example.app`,
  ])("reads %j as no lookup", (host) => {
    expect(parseHost(host, BASE)).toBeNull();
  });

  it.each([undefined, null, 42, ["acme.example.app"]])("reads the non-string value %j as no lookup", (host) => {
    expect(parseHost(host, BASE)).toBeNull();
  });

  it("reads a subdomain as a custom domain without base domains", () => {
    expect(parseHost("acme.example.app", [])).toEqual(domain("acme.example.app"));
  });

  it.each([
    ["acme.localhost:3000", slug("acme")],
    ["Acme-Corp.LOCALHOST.", slug("acme_corp")],
  ])("reads %j as a lookup with the base domain localhost", (host, lookup) => {
    expect(parseHost(host, ["LocalHost."])).toEqual(lookup);
  });

  it.each(["localhost", "localhost:3000", "a.b.localhost"])(
    "reads %j as no lookup with the base domain localhost",
    (host) => {
      expect(parseHost(host, ["localhost"])).toBeNull();
    },
  );

  it("normalizes a base domain in the same way as the host", () => {
    expect(parseHost("acme.example.app", ["Example.APP."])).toEqual(slug("acme"));
  });

  it.each([
    [["example.app", "eu.example.app"]],
    [["eu.example.app", "example.app"]],
  ])("uses the longest of the base domains %j that match", (baseDomains) => {
    expect(parseHost("acme.eu.example.app", baseDomains)).toEqual(slug("acme"));
    expect(parseHost("eu.example.app", baseDomains)).toBeNull();
  });

  it.each(["", "app", "local", "localhost:3000", "0x7f.0x1", "*.example.app", "example.app:443", "https://example.app", "10.0.0.1"])(
    "throws ValidationError for the base domain %j",
    (base) => {
      expect(() => parseHost("acme.example.app", [base])).toThrow(ValidationError);
      // The error belongs to the application, so the host does not hide it.
      expect(() => parseHost("", [base])).toThrow(ValidationError);
    },
  );
});
