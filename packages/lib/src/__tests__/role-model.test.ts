import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bootstrapRolesSql, integrityChecksPlpgsql, APP_READ_TABLES, STRATUM_FUNCTION_BODY_MD5 } from "../role-model.js";
import { setApplyControlRole, STRATUM_CONTROL_ROLE } from "../migration-sql.js";
import * as lib from "../index.js";
import { meetsServerVersion } from "../server-version.js";

describe("bootstrapRolesSql", () => {
  it("creates the default control role and grants it the schema when called without options", () => {
    const sql = bootstrapRolesSql();
    expect(sql).toContain(`CREATE ROLE "${STRATUM_CONTROL_ROLE}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    expect(sql).toContain(`GRANT USAGE, CREATE ON SCHEMA "public" TO "${STRATUM_CONTROL_ROLE}"`);
    expect(sql).toContain(`PERFORM "public".stratum_apply_control_role('stratum_control', 'public')`);
    expect(sql).not.toMatch(/GRANT "stratum_control" TO/);
    expect(sql).not.toMatch(/GRANT SELECT/);
  });

  it("makes the admin role a member of the control role with INHERIT and SET", () => {
    const sql = bootstrapRolesSql({ adminRole: "acme_admin", controlRole: "acme_control" });
    expect(sql).toContain(`GRANT "acme_control" TO "acme_admin" WITH INHERIT TRUE, SET TRUE`);
  });

  it("limits the app role to SELECT on the read list and revokes its control membership", () => {
    const sql = bootstrapRolesSql({ appRole: "acme_app" });
    expect(sql).toContain(`REVOKE "stratum_control" FROM "acme_app"`);
    expect(sql).toContain("REVOKE ALL ON %I.%I FROM %I");
    expect(sql).toContain("GRANT SELECT ON %I.%I TO %I");
    for (const table of APP_READ_TABLES) expect(sql).toContain(`'${table}'`);
    expect(sql).not.toMatch(/ARRAY\['tenants'[^\]]*'api_keys'/);
  });

  it("moves the app role's Stratum objects to the admin role when both are given", () => {
    const sql = bootstrapRolesSql({ adminRole: "acme_admin", appRole: "acme_app" });
    expect(sql).toContain("ALTER TABLE %I.%I OWNER TO %I");
    expect(sql).toContain("ALTER FUNCTION %s OWNER TO %I");
  });

  it.each([["controlRole"], ["adminRole"], ["appRole"], ["schema"]])("rejects a %s that is not a plain identifier", (key) => {
    expect(() => bootstrapRolesSql({ [key]: `x"; DROP TABLE tenants; --` })).toThrow(/Invalid/);
  });

  it("runs with only pg_catalog on the search path and resets it at the end", () => {
    const sql = bootstrapRolesSql({ adminRole: "acme_admin", appRole: "acme_app" });
    const firstStatement = sql.split("\n").find((l) => l.trim() !== "" && !l.startsWith("--"));
    expect(firstStatement).toBe("SET search_path = pg_catalog, pg_temp;");
    expect(sql.trimEnd().endsWith("RESET search_path;")).toBe(true);
  });

  it("refuses an older server before it reads or changes an object", () => {
    const sql = bootstrapRolesSql({ adminRole: "acme_admin", appRole: "acme_app" });
    const guard = sql.indexOf("Stratum needs PostgreSQL 16 or later");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(sql.indexOf("DECLARE"));
    expect(guard).toBeLessThan(sql.indexOf("GRANT "));
  });

  it("revokes CREATE on the schema from PUBLIC and from the app role", () => {
    const sql = bootstrapRolesSql({ appRole: "acme_app", schema: "acme" });
    expect(sql).toContain('REVOKE CREATE ON SCHEMA "acme" FROM PUBLIC;');
    expect(sql).toContain('REVOKE CREATE ON SCHEMA "acme" FROM "acme_app";');
  });

  it("is exported from the package entry point with the control role constant", () => {
    expect(lib.bootstrapRolesSql).toBe(bootstrapRolesSql);
    expect(lib.STRATUM_CONTROL_ROLE).toBe("stratum_control");
  });
});

const schemaFile = (name: string): string => fs.readFileSync(path.resolve(__dirname, "..", name), "utf8");
const BASELINE = "baseline.sql";
const SCHEMA_20 = "migrations/100_schema_20.sql";

/** The body of the last `CREATE FUNCTION <name>(` in the baseline file and the 2.x migrations. */
function lastBody(name: string): string {
  let body: string | undefined;
  for (const file of [BASELINE, SCHEMA_20]) {
    const sql = schemaFile(file);
    for (const match of sql.matchAll(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${name}\\(`, "g"))) {
      const rest = sql.slice(match.index);
      const tag = rest.match(/\$(\w*)\$/);
      if (!tag || tag.index === undefined) continue;
      const start = tag.index + tag[0].length;
      body = rest.slice(start, rest.indexOf(tag[0], start));
    }
  }
  if (body === undefined) throw new Error(`no definition of ${name} in the schema files`);
  return body;
}

/** The statement that defines stratum_apply_control_role() in a schema file. */
function applyFunction(file: string): string {
  const sql = schemaFile(file);
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION stratum_apply_control_role(");
  return sql.slice(start, sql.indexOf("$apply$;", start));
}

describe("the integrity check of bootstrapRolesSql", () => {
  it.each(Object.keys(STRATUM_FUNCTION_BODY_MD5))("pins the body of %s that the schema files define", (name) => {
    expect(crypto.createHash("md5").update(lastBody(name)).digest("hex")).toBe(STRATUM_FUNCTION_BODY_MD5[name]);
  });

  it("is the check baseline.sql runs before it applies the control role, statement for statement", () => {
    const sql = schemaFile(BASELINE);
    const control = sql.slice(sql.indexOf("DO $control$"));
    expect(control).toContain(integrityChecksPlpgsql());
    expect(control.indexOf(integrityChecksPlpgsql())).toBeLessThan(control.indexOf("EXECUTE pg_catalog.format('SELECT %I.stratum_apply_control_role"));
    expect(bootstrapRolesSql()).toContain(integrityChecksPlpgsql());
  });

  it("finds one definition of stratum_apply_control_role() in baseline.sql and in the 2.0 migration", () => {
    expect(applyFunction(BASELINE).length).toBeGreaterThan(1000);
    expect(applyFunction(SCHEMA_20)).toBe(applyFunction(BASELINE));
  });

  it("covers the _migrations table", () => {
    expect(integrityChecksPlpgsql()).toMatch(/v_tables := ARRAY\['_migrations'/);
  });

  it("runs before every other statement of the bootstrap SQL", () => {
    const sql = bootstrapRolesSql({ adminRole: "acme_admin", appRole: "acme_app" });
    const check = sql.indexOf("carry objects the Stratum migrations did not create");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(sql.indexOf("CREATE ROLE"));
    expect(check).toBeLessThan(sql.indexOf("stratum_apply_control_role('"));
  });
});

describe("setApplyControlRole", () => {
  it("sets stratum.apply_control_role for the transaction only when asked", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as import("pg").PoolClient;
    await setApplyControlRole(client, undefined);
    await setApplyControlRole(client, false);
    expect(query).not.toHaveBeenCalled();
    await setApplyControlRole(client, true);
    expect(query).toHaveBeenCalledWith("SELECT pg_catalog.set_config('stratum.apply_control_role', 'on', true)");
  });
});

describe("warnLegacyKeyHash", () => {
  it("warns once per process however often a legacy key hash authenticates", async () => {
    vi.resetModules();
    const { warnLegacyKeyHash } = await import("../role-model.js");
    const warn = vi.fn();
    const logger = { info: vi.fn(), error: vi.fn(), warn };
    warnLegacyKeyHash(logger);
    warnLegacyKeyHash(logger);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("allowLegacyKeyHashes");
  });
});

describe("warnLegacyKeyHashRefused", () => {
  it("warns once per process and names the option, without a value of the key", async () => {
    vi.resetModules();
    const { warnLegacyKeyHashRefused } = await import("../role-model.js");
    const warn = vi.fn();
    const logger = { info: vi.fn(), error: vi.fn(), warn };
    warnLegacyKeyHashRefused(logger);
    warnLegacyKeyHashRefused(logger);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toHaveLength(1);
    expect(String(warn.mock.calls[0][0])).toContain("allowLegacyKeyHashes: true");
    expect(String(warn.mock.calls[0][0])).toContain("STRATUM_ALLOW_LEGACY_KEY_HASHES=true");
  });
});

describe("meetsServerVersion", () => {
  it.each([
    [150019, false],
    [160000, true],
    [190000, true],
  ])("answers for server_version_num %i", (versionNum, supported) => {
    expect(meetsServerVersion(versionNum)).toBe(supported);
  });
});
