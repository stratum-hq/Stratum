import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { TenantDomainConflictError, TenantDomainNotFoundError, ValidationError } from "@stratum-hq/core";

/** The domain routes and by-host, in the real app with a stand-in library. */

const KEY_TENANT = "11111111-1111-4111-8111-111111111111";
const CHILD = "22222222-2222-4222-8222-222222222222";
const OTHER = "99999999-9999-4999-8999-999999999999";

const KEYS = vi.hoisted(() => ({
  "sk_test_operator": null,
  "sk_test_scoped": "11111111-1111-4111-8111-111111111111",
}) as Record<string, string | null>);

const lib = vi.hoisted(() => ({
  initialize: vi.fn(async () => undefined),
  validateApiKey: vi.fn(),
  getTenant: vi.fn(),
  addTenantDomain: vi.fn(),
  verifyTenantDomain: vi.fn(),
  removeTenantDomain: vi.fn(),
  listTenantDomains: vi.fn(),
  resolveTenantByHost: vi.fn(),
}));

vi.mock("@stratum-hq/lib", () => ({
  Stratum: class {
    constructor() {
      return lib;
    }
  },
}));
vi.mock("../db/connection.js", () => ({ getPool: () => ({}), getAdminPool: () => undefined }));

let app: FastifyInstance;

beforeAll(async () => {
  const { buildApp } = await import("../app.js");
  app = await buildApp();
  app.log.level = "silent";
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  lib.validateApiKey.mockImplementation(async (key: string) =>
    key in KEYS
      ? { key_id: key, tenant_id: KEYS[key], scopes: ["read", "write", "admin"], rate_limit_max: null, rate_limit_window: null }
      : null,
  );
  lib.getTenant.mockImplementation(async (id: string) => ({
    id,
    status: "active",
    ancestry_path: id === CHILD ? `/${KEY_TENANT}` : "/",
  }));
});

function call(method: "GET" | "POST" | "DELETE", url: string, key?: string, payload?: object) {
  return app.inject({ method, url, payload, headers: key ? { "x-api-key": key } : {} });
}

const ROUTES = [
  ["GET", `/api/v1/tenants/${CHILD}/domains`],
  ["POST", `/api/v1/tenants/${CHILD}/domains`],
  ["POST", `/api/v1/tenants/${CHILD}/domains/acme.com/verify`],
  ["DELETE", `/api/v1/tenants/${CHILD}/domains/acme.com`],
  ["GET", "/api/v1/tenants/by-host?host=acme.com"],
] as const;

describe("domain routes", () => {
  it.each(ROUTES)("%s %s answers 401 without a key", async (method, url) => {
    expect((await call(method, url)).statusCode).toBe(401);
  });

  it.each(ROUTES)("%s %s is counted by the per-key rate limit", async (method, url) => {
    const res = await call(method, url, "sk_test_operator", method === "POST" ? { domain: "acme.com" } : undefined);
    expect(res.headers["x-ratelimit-remaining"]).toBeDefined();
  });

  it("adds a domain with the audit context and answers 201", async () => {
    lib.addTenantDomain.mockResolvedValue({ domain: "acme.com" });
    const res = await call("POST", `/api/v1/tenants/${CHILD}/domains`, "sk_test_scoped", { domain: "acme.com" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ domain: "acme.com" });
    expect(lib.addTenantDomain).toHaveBeenCalledWith(CHILD, "acme.com", expect.objectContaining({ actor_id: "sk_test_scoped" }));
  });

  it("answers 400 when the body has no domain", async () => {
    const res = await call("POST", `/api/v1/tenants/${CHILD}/domains`, "sk_test_scoped", {});
    expect(res.statusCode).toBe(400);
    expect(lib.addTenantDomain).not.toHaveBeenCalled();
  });

  it("lists the domains of a tenant", async () => {
    lib.listTenantDomains.mockResolvedValue([{ domain: "acme.com" }]);
    const res = await call("GET", `/api/v1/tenants/${CHILD}/domains`, "sk_test_scoped");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ domain: "acme.com" }]);
    expect(lib.listTenantDomains).toHaveBeenCalledWith(CHILD);
  });

  it("verifies a domain for an operator key, with the audit context", async () => {
    lib.verifyTenantDomain.mockResolvedValue({ domain: "acme.com" });
    const res = await call("POST", `/api/v1/tenants/${CHILD}/domains/acme.com/verify`, "sk_test_operator");
    expect(res.statusCode).toBe(200);
    expect(lib.verifyTenantDomain).toHaveBeenCalledWith(CHILD, "acme.com", expect.objectContaining({ actor_id: "sk_test_operator" }));
  });

  it("answers 403 to a tenant-scoped admin key on verify", async () => {
    const res = await call("POST", `/api/v1/tenants/${CHILD}/domains/acme.com/verify`, "sk_test_scoped");
    expect(res.statusCode).toBe(403);
    expect(lib.verifyTenantDomain).not.toHaveBeenCalled();
  });

  it("removes a domain with the audit context and answers 204", async () => {
    const res = await call("DELETE", `/api/v1/tenants/${CHILD}/domains/acme.com`, "sk_test_scoped");
    expect(res.statusCode).toBe(204);
    expect(lib.removeTenantDomain).toHaveBeenCalledWith(CHILD, "acme.com", expect.objectContaining({ actor_id: "sk_test_scoped" }));
  });

  it("passes a domain with 253 characters and a final dot to the library", async () => {
    const domain = `${`${"a".repeat(63)}.`.repeat(3)}${"b".repeat(61)}.`;
    expect(domain).toHaveLength(254);
    const res = await call("DELETE", `/api/v1/tenants/${CHILD}/domains/${domain}`, "sk_test_scoped");
    expect(res.statusCode).toBe(204);
    expect(lib.removeTenantDomain).toHaveBeenCalledWith(CHILD, domain, expect.anything());
  });

  it("answers 409 for a conflict and 404 for a domain that the tenant does not have", async () => {
    lib.addTenantDomain.mockRejectedValue(new TenantDomainConflictError("acme.com"));
    lib.removeTenantDomain.mockRejectedValue(new TenantDomainNotFoundError("acme.com"));
    const conflict = await call("POST", `/api/v1/tenants/${CHILD}/domains`, "sk_test_operator", { domain: "acme.com" });
    const missing = await call("DELETE", `/api/v1/tenants/${CHILD}/domains/acme.com`, "sk_test_operator");
    expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, "TENANT_DOMAIN_CONFLICT"]);
    expect([missing.statusCode, missing.json().error.code]).toEqual([404, "TENANT_DOMAIN_NOT_FOUND"]);
  });
});

describe("GET /api/v1/tenants/by-host", () => {
  const tenant = (id: string, ancestry_path = "/", status = "active") => ({ id, ancestry_path, status });

  it("passes the host and each base_domain to the library", async () => {
    lib.resolveTenantByHost.mockResolvedValue(tenant(OTHER));
    const res = await call(
      "GET",
      "/api/v1/tenants/by-host?host=Acme.example.app%3A443&base_domain=example.app&base_domain=localhost",
      "sk_test_operator",
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(tenant(OTHER));
    expect(lib.resolveTenantByHost).toHaveBeenCalledWith("Acme.example.app:443", {
      baseDomains: ["example.app", "localhost"],
    });
    expect(lib.getTenant).not.toHaveBeenCalled();
  });

  it.each([
    ["the key's own tenant", tenant(KEY_TENANT)],
    ["a tenant below the key's tenant", tenant(CHILD, `/${KEY_TENANT}`)],
    ["a suspended tenant below the key's tenant", tenant(CHILD, `/${KEY_TENANT}`, "suspended")],
  ])("answers a scoped key with %s", async (_name, found) => {
    lib.resolveTenantByHost.mockResolvedValue(found);
    const res = await call("GET", "/api/v1/tenants/by-host?host=acme.com", "sk_test_scoped");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(found);
  });

  it("gives the same answer for a tenant outside the scope of the key and for an unknown host", async () => {
    const answer = async (found: unknown) => {
      lib.resolveTenantByHost.mockResolvedValue(found);
      const res = await call("GET", "/api/v1/tenants/by-host?host=acme.com", "sk_test_scoped");
      // These headers differ between any two requests.
      const { date: _date, "x-ratelimit-remaining": _a, "x-ratelimit-reset": _b, ...headers } = res.headers;
      return { status: res.statusCode, body: res.body, headers };
    };
    const hidden = await answer(tenant(OTHER, `/${CHILD}`));
    expect(hidden).toEqual(await answer(null));
    expect(hidden.status).toBe(404);
    expect(JSON.parse(hidden.body).error.code).toBe("TENANT_NOT_FOUND");
  });

  it.each([
    ["no host", ""],
    ["two hosts", "?host=a.com&host=b.com"],
  ])("answers 400 with %s", async (_name, query) => {
    const res = await call("GET", `/api/v1/tenants/by-host${query}`, "sk_test_operator");
    expect(res.statusCode).toBe(400);
    expect(lib.resolveTenantByHost).not.toHaveBeenCalled();
  });

  it("answers 400 for a base domain that the library refuses", async () => {
    lib.resolveTenantByHost.mockRejectedValue(new ValidationError("not a domain name"));
    const res = await call("GET", "/api/v1/tenants/by-host?host=a.com&base_domain=app", "sk_test_operator");
    expect(res.statusCode).toBe(400);
  });
});
