import { describe, it, expect } from "vitest";
import { nodeVersionCheck, serverVersionCheck } from "../readiness.js";

describe("readiness check of the server version", () => {
  it("fails a server older than PostgreSQL 16 and names the upgrade", () => {
    const result = serverVersionCheck(150012);
    expect(result.status).toBe("fail");
    expect(result.summary).toContain("15.12");
    expect(result.details).toEqual(["Upgrade the server to PostgreSQL 16 or later"]);
  });

  it("passes PostgreSQL 16 and later", () => {
    for (const version of [160000, 180004, 190000]) expect(serverVersionCheck(version).status).toBe("pass");
  });
});

describe("readiness check of the Node.js version", () => {
  it("fails Node.js older than 22.12 and names the upgrade", () => {
    for (const version of ["20.20.2", "22.11.0"]) {
      expect(nodeVersionCheck(version)).toMatchObject({ status: "fail", details: ["Upgrade Node.js to 22.12 or later"] });
    }
  });

  it("passes Node.js 22.12 and later", () => {
    for (const version of ["22.12.0", "24.0.0"]) expect(nodeVersionCheck(version).status).toBe("pass");
  });
});
