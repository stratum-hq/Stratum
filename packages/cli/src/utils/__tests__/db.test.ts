import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type pg from "pg";
import { STRATUM_TABLES } from "@stratum-hq/lib";
import {
  controlRoleFlag,
  crossTenantRunner,
  findStratumSchema,
  loginSchemaWarning,
  getAdminConnectionString,
  getConnectionString,
  requireAdminConnectionString,
  scanTables,
} from "../db.js";

const DEFAULT = "postgres://stratum_app:stratum_dev@localhost:5432/stratum";

describe("getConnectionString", () => {
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = savedEnv;
    }
  });

  it("returns the --database-url flag when provided", () => {
    expect(getConnectionString({ "database-url": "postgres://flag" })).toBe("postgres://flag");
  });

  it("returns the -d flag when provided", () => {
    expect(getConnectionString({ d: "postgres://short" })).toBe("postgres://short");
  });

  it("prefers the flag over DATABASE_URL", () => {
    process.env.DATABASE_URL = "postgres://env";
    expect(getConnectionString({ "database-url": "postgres://flag" })).toBe("postgres://flag");
  });

  it("falls back to DATABASE_URL when no flag is given", () => {
    process.env.DATABASE_URL = "postgres://env";
    expect(getConnectionString({})).toBe("postgres://env");
  });

  it("returns the built-in default when neither flag nor env is set", () => {
    expect(getConnectionString({})).toBe(DEFAULT);
  });

  it("ignores a valueless (boolean) flag and falls through", () => {
    process.env.DATABASE_URL = "postgres://env";
    // `--database-url` with no value parses to boolean true, which is not a string
    expect(getConnectionString({ "database-url": true })).toBe("postgres://env");
  });
});

describe("scanTables SQL", () => {
  async function capturedSql(): Promise<string> {
    let sql = "";
    // scanTables runs its query on a client with the search path pinned.
    const client = {
      query: (text: string) => {
        if (text.includes("pg_tables")) sql = text;
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    };
    const fakePool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await scanTables(fakePool);
    return sql;
  }

  // Regression for #167: the underscore in the internal-table filter must reach
  // Postgres as an escaped literal '\_%'. If the backslash is dropped, Postgres
  // sees the bare '_' single-char wildcard and NOT LIKE '_%' excludes every
  // non-empty table name, so the scan can never report an orphan table.
  it("escapes the underscore so Postgres receives a literal '\\_%'", async () => {
    const sql = await capturedSql();
    // The runtime string contains a real backslash before the underscore.
    expect(sql).toMatch(/NOT LIKE '\\_%'/);
  });

  it("does not emit the bare-wildcard predicate NOT LIKE '_%'", async () => {
    const sql = await capturedSql();
    // Strip the correctly-escaped occurrence, then assert no bare '_%' remains.
    const withoutEscaped = sql.replace(/NOT LIKE '\\_%'/g, "");
    expect(withoutEscaped).not.toMatch(/NOT LIKE '_%'/);
  });
});

describe("scanTables exclusions", () => {
  it("passes the table list from @stratum-hq/lib as the exclusion parameter", async () => {
    let sql = "";
    let params: unknown[] | undefined;
    const client = {
      query: (text: string, values?: unknown[]) => {
        if (text.includes("pg_tables")) {
          sql = text;
          params = values;
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    };
    const fakePool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await scanTables(fakePool);
    expect(sql).toContain("t.tablename = ANY($1::text[])");
    expect(params).toEqual([STRATUM_TABLES, null, null, null, ["public"], "public"]);
    expect(STRATUM_TABLES).toContain("principal_roles");
  });

  it("passes --control-role as the control role the policy check accepts", async () => {
    let params: unknown[] | undefined;
    const client = {
      query: (text: string, values?: unknown[]) => {
        if (text.includes("pg_tables")) params = values;
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    };
    const fakePool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    await scanTables(fakePool, "acme_control");
    expect(params).toEqual([STRATUM_TABLES, "acme_control", null, null, ["public"], "public"]);
  });
});

describe("admin connection and role flags", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers --admin-database-url over DATABASE_ADMIN_URL", () => {
    vi.stubEnv("DATABASE_ADMIN_URL", "postgres://env-admin");
    expect(getAdminConnectionString({ "admin-database-url": "postgres://flag-admin" })).toBe("postgres://flag-admin");
  });

  it("falls back to DATABASE_ADMIN_URL, and to no admin connection when neither is set", () => {
    vi.stubEnv("DATABASE_ADMIN_URL", "postgres://env-admin");
    expect(getAdminConnectionString({})).toBe("postgres://env-admin");
    vi.stubEnv("DATABASE_ADMIN_URL", "");
    expect(getAdminConnectionString({})).toBeUndefined();
  });

  it("accepts a plain lowercase --control-role and refuses anything else", () => {
    expect(controlRoleFlag({})).toBeUndefined();
    expect(controlRoleFlag({ "control-role": "acme_control" })).toBe("acme_control");
    expect(() => controlRoleFlag({ "control-role": true })).toThrow(/needs a value/);
    expect(() => controlRoleFlag({ "control-role": 'x"; DROP ROLE y; --' })).toThrow(/Invalid --control-role/);
    expect(() => controlRoleFlag({ "control-role": "Acme" })).toThrow(/Invalid --control-role/);
  });
});

describe("requireAdminConnectionString", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["no flag and no variable", undefined, {}],
    ["an empty DATABASE_ADMIN_URL", "", {}],
    ["an empty flag and no variable", "", { "admin-database-url": "" }],
    ["a flag without a value", "", { "admin-database-url": true }],
  ])("names both sources and the guide with %s", (_name, env, flags) => {
    vi.stubEnv("DATABASE_ADMIN_URL", env);
    vi.stubEnv("DATABASE_URL", "postgres://app:app-password@localhost/db");
    let message = "";
    try {
      requireAdminConnectionString(flags as Record<string, string | boolean>);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("DATABASE_ADMIN_URL");
    expect(message).toContain("--admin-database-url");
    expect(message).toContain("https://docs.stratum-hq.org/guides/hardening-roles/");
    expect(message).not.toContain("app-password");
  });

  it("takes DATABASE_ADMIN_URL when the flag is empty", () => {
    vi.stubEnv("DATABASE_ADMIN_URL", "postgres://env-admin");
    expect(requireAdminConnectionString({ "admin-database-url": "" })).toBe("postgres://env-admin");
  });
});

describe("crossTenantRunner", () => {
  /** A pool whose login the role query reports as `member`. */
  function pool(member: boolean): pg.Pool {
    const client = {
      query: (text: string) => Promise.resolve({ rows: text.includes("pg_has_role") ? [{ ok: member }] : [] }),
      release: () => undefined,
    };
    return { connect: () => Promise.resolve(client), query: client.query } as unknown as pg.Pool;
  }

  it("refuses an admin login that is not a member of the control role", async () => {
    await expect(crossTenantRunner(pool(false), undefined)).rejects.toThrow(/not a member of the control role/);
  });

  it("runs the function on the admin login and sets no legacy setting", async () => {
    const run = await crossTenantRunner(pool(true), undefined);
    await expect(run(async (_client, schema) => schema)).resolves.toBe('"public"');
  });
});

describe("findStratumSchema", () => {
  /** A pool whose catalog has the Stratum tables in `schemas`, and whose search path finds tenants in `onPath`. */
  function pool(schemas: string[], onPath?: string): pg.Pool {
    const catalog = { rows: schemas.map((nsp) => ({ nsp })) };
    const query = (text: string) => {
      if (text.includes("HAVING count")) return Promise.resolve(catalog);
      if (text.includes("to_regclass")) return Promise.resolve({ rows: onPath ? [{ nsp: onPath }] : [] });
      return Promise.resolve({ rows: [] });
    };
    return { query, connect: () => Promise.resolve({ query, release: () => undefined }) } as unknown as pg.Pool;
  }

  it("returns the only schema that has the Stratum tables", async () => {
    await expect(findStratumSchema(pool(["tenancy"]), {})).resolves.toBe("tenancy");
  });

  it("returns null when no schema has them", async () => {
    await expect(findStratumSchema(pool([]), {})).resolves.toBeNull();
    await expect(findStratumSchema(pool([]), { schema: "tenancy" })).resolves.toBeNull();
  });

  it("takes the schema of the search path when more than one schema has them", async () => {
    await expect(findStratumSchema(pool(["a", "b"], "b"), {})).resolves.toBe("b");
  });

  it("names the schemas and --schema when the search path finds none of them", async () => {
    await expect(findStratumSchema(pool(["a", "b"], "other"), {})).rejects.toThrow(/a, b.*--schema/);
  });

  it("takes the schema of the admin login's search path when there is an admin pool", async () => {
    await expect(findStratumSchema(pool(["a", "b"], "a"), {}, pool(["a", "b"], "b"))).resolves.toBe("b");
  });

  it("warns only when the two logins find different Stratum schemas", async () => {
    await expect(loginSchemaWarning(pool(["a", "b"], "a"), pool(["a", "b"], "b"))).resolves.toMatch(/"a".*"b"/);
    await expect(loginSchemaWarning(pool(["a", "b"], "a"), pool(["a", "b"], "a"))).resolves.toBeNull();
    await expect(loginSchemaWarning(pool(["a"], "own"), pool(["a"], "a"))).resolves.toBeNull();
  });

  it("takes the schema that --schema names", async () => {
    await expect(findStratumSchema(pool(["a", "b"], "a"), { schema: "b" })).resolves.toBe("b");
  });

  it.each(["My Strat", "my-strat", "Stratum"])("takes %j from --schema", async (schema) => {
    await expect(findStratumSchema(pool([schema, "b"]), { schema })).resolves.toBe(schema);
  });

  it.each([true, ""])("refuses --schema %j", async (schema) => {
    await expect(findStratumSchema(pool(["a"]), { schema })).rejects.toThrow("--schema needs a value");
  });

  it("refuses a --schema that has no Stratum tables", async () => {
    await expect(findStratumSchema(pool(["a"]), { schema: "b" })).rejects.toThrow(/"b".*a/);
  });
});

describe("scanTables and the catalog", () => {
  it("reads the tenant_id column from pg_attribute, and the control role from the tenants policy", async () => {
    let sql = "";
    const client = {
      query: (text: string) => {
        if (text.includes("pg_tables")) sql = text;
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    };
    await scanTables({ connect: () => Promise.resolve(client) } as unknown as pg.Pool);
    expect(sql).toContain("pg_attribute");
    expect(sql).not.toContain("information_schema");
    expect(sql).toContain("stratum_control_plane");
  });
});
