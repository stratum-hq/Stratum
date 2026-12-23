import { describe, it, expect } from "vitest";
import { patchedPostgresCheck } from "../patched-postgres.js";

describe("patchedPostgresCheck", () => {
  it.each([
    [150019, "15.19", "15.20"],
    [160015, "16.15", "16.16"],
    [170011, "17.11", "17.12"],
    [180006, "18.6", "18.7"],
  ])("warns for server_version_num %i", (versionNum, running, patched) => {
    const result = patchedPostgresCheck(versionNum);

    expect(result?.status).toBe("warn");
    const text = [result?.summary, ...(result?.details ?? [])].join("\n");
    expect(text).toContain(`PostgreSQL ${running}`);
    expect(text).toContain(patched);
    expect(text).toContain("https://www.postgresql.org/support/security/");
  });

  it.each([150020, 160016, 170012, 180007, 190000])("does not warn for server_version_num %i", (versionNum) => {
    expect(patchedPostgresCheck(versionNum)).toBeNull();
  });

  it.each([140001, 200000])("gives no result for the unlisted major of server_version_num %i", (versionNum) => {
    expect(patchedPostgresCheck(versionNum)).toBeNull();
  });
});
