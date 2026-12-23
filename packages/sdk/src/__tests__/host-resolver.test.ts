import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import express from "express";
import Fastify from "fastify";
import type { AddressInfo } from "node:net";
import type { ResolvedTenantContext, TenantNode } from "@stratum-hq/core";
import { expressMiddleware } from "../middleware/express.js";
import { fastifyPlugin } from "../middleware/fastify.js";
import { hostResolver } from "../index.js";
import type { MiddlewareOptions } from "../types.js";
import { StratumClient } from "../client.js";

const HOST_TENANT = "11111111-1111-4111-8111-111111111111";
const HEADER_TENANT = "22222222-2222-4222-8222-222222222222";
const OTHER_TENANT = "33333333-3333-4333-8333-333333333333";
const HOSTS: Record<string, string> = { "acme.example.app": HOST_TENANT, "other.example.app": OTHER_TENANT };

function ctx(tenantId: string): ResolvedTenantContext {
  return {
    tenant_id: tenantId,
    ancestry_path: `/${tenantId}`,
    depth: 0,
    resolved_config: {},
    resolved_permissions: {},
    isolation_strategy: "SHARED_RLS",
  };
}

function makeClient() {
  const resolveTenant = vi.fn(async (id: string) => ctx(id));
  const resolveTenantByHost = vi.fn(async (host: string, _options?: { baseDomains?: string[] }) => {
    const id = HOSTS[host];
    return id ? ({ id } as TenantNode) : null;
  });
  const client = { resolveTenant, resolveTenantByHost } as unknown as StratumClient;
  return { client, resolveTenantByHost };
}

describe("hostResolver", () => {
  it("returns the ID of the tenant of the Host header", async () => {
    const { client, resolveTenantByHost } = makeClient();
    await expect(hostResolver(client).resolve({ headers: { host: "acme.example.app" } })).resolves.toBe(HOST_TENANT);
    expect(resolveTenantByHost).toHaveBeenCalledWith("acme.example.app", { baseDomains: undefined });
  });

  it("passes baseDomains to the client", async () => {
    const { client, resolveTenantByHost } = makeClient();
    await hostResolver(client, { baseDomains: ["example.app"] }).resolve({ headers: { host: "acme.example.app" } });
    expect(resolveTenantByHost).toHaveBeenCalledWith("acme.example.app", { baseDomains: ["example.app"] });
  });

  it("returns null for an unknown host", async () => {
    const { client } = makeClient();
    await expect(hostResolver(client).resolve({ headers: { host: "nobody.example.app" } })).resolves.toBeNull();
  });

  it("does not read X-Forwarded-Host", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const req = { headers: { "x-forwarded-host": "acme.example.app" } };
    await expect(hostResolver(client).resolve(req)).resolves.toBeNull();
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it.each([
    ["no Host header", { headers: {} }],
    ["an empty Host header", { headers: { host: "" } }],
    ["no headers", {}],
  ])("does not call the control plane for a request with %s", async (_name, req) => {
    const { client, resolveTenantByHost } = makeClient();
    await expect(hostResolver(client).resolve(req)).resolves.toBeNull();
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it("reads the host from getHost and not from the Host header", async () => {
    const { client } = makeClient();
    const resolver = hostResolver(client, { getHost: () => "other.example.app" });
    await expect(resolver.resolve({ headers: { host: "acme.example.app" } })).resolves.toBe(OTHER_TENANT);
  });

  it.each([undefined, ""])("does not call the control plane when getHost returns %o", async (value) => {
    const { client, resolveTenantByHost } = makeClient();
    const resolver = hostResolver(client, { getHost: () => value });
    await expect(resolver.resolve({ headers: { host: "acme.example.app" } })).resolves.toBeNull();
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it("rejects with the error of getHost", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const resolver = hostResolver(client, {
      getHost: () => {
        throw new Error("no proxy header");
      },
    });
    await expect(resolver.resolve({ headers: {} })).rejects.toThrow("no proxy header");
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it("rejects with a new error that has the error of the client as its cause", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const cause = new TypeError("fetch failed");
    resolveTenantByHost.mockRejectedValue(cause);
    const err = await hostResolver(client)
      .resolve({ headers: { host: "acme.example.app" } })
      .then(() => null, (e: Error) => e);
    expect(err?.message).toBe("[stratum] hostResolver: the control plane call failed");
    expect(err?.cause).toBe(cause);
    expect(err).not.toHaveProperty("statusCode");
    expect(err).not.toHaveProperty("status");
  });
});

interface Outcome {
  status: number;
  tenantId?: string;
  /** The response body of a request that did not succeed. */
  body?: string;
}

/** Send one request to a real server with the middleware, and return the outcome. */
type Send = (client: StratumClient, options: MiddlewareOptions, headers: Record<string, string>) => Promise<Outcome>;

const sendExpress: Send = async (client, options, headers) => {
  const app = express();
  app.set("env", process.env.NODE_ENV);
  app.use(expressMiddleware(client, options));
  app.get("/", (req, res) => {
    res.json({ tenant_id: (req as unknown as { tenant: ResolvedTenantContext }).tenant.tenant_id });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await get(port, headers);
  } finally {
    server.close();
  }
};

const sendFastify: Send = async (client, options, headers) => {
  const app = Fastify();
  await app.register(fastifyPlugin, { client, ...options });
  app.get("/", async (request) => ({
    tenant_id: (request as unknown as { tenant: ResolvedTenantContext }).tenant.tenant_id,
  }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    return await get((app.server.address() as AddressInfo).port, headers);
  } finally {
    await app.close();
  }
};

/** GET with node:http, because fetch does not let a caller set the Host header. */
function get(port: number, headers: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/", headers, agent: false }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve(status === 200 ? { status, tenantId: (JSON.parse(text) as { tenant_id: string }).tenant_id } : { status, body: text });
        });
      })
      .on("error", reject);
  });
}

describe.each([
  ["expressMiddleware", sendExpress],
  ["fastifyPlugin", sendFastify],
])("%s with tenantHeader and hostResolver", (_name, send) => {
  const spoofed = {
    host: "acme.example.app",
    "x-tenant-id": HEADER_TENANT,
    "x-forwarded-host": "other.example.app",
  };

  it("sets the tenant from the Host header when tenantHeader is false", async () => {
    const { client } = makeClient();
    const out = await send(client, { tenantHeader: false, resolvers: [hostResolver(client)] }, spoofed);
    expect(out).toEqual({ status: 200, tenantId: HOST_TENANT });
  });

  it("reads the tenant header before the resolvers by default", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const out = await send(client, { resolvers: [hostResolver(client)] }, spoofed);
    expect(out).toEqual({ status: 200, tenantId: HEADER_TENANT });
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it.each<[string, MiddlewareOptions]>([
    ["headerName", { headerName: "X-Tenant-ID" }],
    ["trustTenantHeader", { jwtVerify: () => null, trustTenantHeader: true }],
  ])("ignores %s when tenantHeader is false", async (_option, options) => {
    const { client } = makeClient();
    const out = await send(client, { ...options, tenantHeader: false }, spoofed);
    expect(out.status).toBe(400);
  });

  it("continues with the next resolver for an unknown host", async () => {
    const { client } = makeClient();
    const next = { resolve: () => OTHER_TENANT };
    const out = await send(
      client,
      { tenantHeader: false, resolvers: [hostResolver(client), next] },
      { host: "nobody.example.app" },
    );
    expect(out).toEqual({ status: 200, tenantId: OTHER_TENANT });
  });

  it("reports an error of the client and does not try the next resolver", async () => {
    const { client, resolveTenantByHost } = makeClient();
    resolveTenantByHost.mockRejectedValue(new TypeError("fetch failed"));
    const next = { resolve: vi.fn(() => OTHER_TENANT) };
    const out = await send(client, { resolvers: [hostResolver(client), next] }, { host: "acme.example.app" });
    expect(out.status).toBe(500);
    expect(next.resolve).not.toHaveBeenCalled();
  });

  it("binds the tenant of a verified token before the host", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const out = await send(
      client,
      { jwtVerify: () => ({ tenant_id: OTHER_TENANT }), tenantHeader: false, resolvers: [hostResolver(client)] },
      { host: "acme.example.app", authorization: "Bearer token" },
    );
    expect(out).toEqual({ status: 200, tenantId: OTHER_TENANT });
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });

  it("rejects a token that does not verify and does not read the host", async () => {
    const { client, resolveTenantByHost } = makeClient();
    const out = await send(
      client,
      { jwtVerify: () => null, resolvers: [hostResolver(client)] },
      { host: "acme.example.app", authorization: "Bearer token" },
    );
    expect(out.status).toBe(401);
    expect(resolveTenantByHost).not.toHaveBeenCalled();
  });
});

const API_KEY = "sk_test_host_resolver_secret";

describe("a failed host lookup on the default error handlers", () => {
  // A stand-in control plane. The first label of the base domain selects the failure.
  const controlPlane = http.createServer((req, res) => {
    if (req.url?.includes("base_domain=unauthorized")) {
      res.writeHead(401).end();
    } else if (req.url?.includes("base_domain=invalid")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "Invalid base domain" } }));
    }
    // Each other request gets no answer, so the client times out.
  });
  let client: StratumClient;

  beforeAll(async () => {
    await new Promise<void>((resolve) => controlPlane.listen(0, "127.0.0.1", resolve));
    const { port } = controlPlane.address() as AddressInfo;
    client = new StratumClient({ controlPlaneUrl: `http://127.0.0.1:${port}`, apiKey: API_KEY, timeoutMs: 200 });
    // The default error handler of Express hides the error from the response only in production.
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    controlPlane.closeAllConnections();
    controlPlane.close();
  });

  const failures: [string, string, string][] = [
    ["a rejected API key", "unauthorized.example", "UnauthorizedError"],
    ["a timeout", "slow.example", "TimeoutError"],
    ["an invalid base domain", "invalid.example", "ValidationError"],
  ];

  describe.each(failures)("with %s", (_name, base, causeName) => {
    const options = (): MiddlewareOptions => ({ resolvers: [hostResolver(client, { baseDomains: [base] })] });

    /** Return the error that the client gave to the resolver in the last call. */
    const clientError = (lookup: { mock: { results: { value: unknown }[] } }) =>
      (lookup.mock.results.at(-1)?.value as Promise<unknown>).then(
        () => null,
        (err: Error) => err,
      );

    it("answers 500 in Express, and onError gets the cause", async () => {
      const lookup = vi.spyOn(client, "resolveTenantByHost");
      const onError = vi.fn();
      const out = await sendExpress(client, { ...options(), onError }, { host: "acme.example.app" });
      expect(out.status).toBe(500);
      const err = onError.mock.calls[0]?.[0] as Error;
      const cause = await clientError(lookup);
      expect(cause?.name).toBe(causeName);
      expect(err.cause).toBe(cause);
      expect(err.message).toBe("[stratum] hostResolver: the control plane call failed");
      expect(out.body).not.toContain(cause?.message);
      expect(out.body).not.toContain(API_KEY);
    });

    it("answers 500 in Fastify without the text of the cause", async () => {
      const lookup = vi.spyOn(client, "resolveTenantByHost");
      const out = await sendFastify(client, options(), { host: "acme.example.app" });
      expect(out.status).toBe(500);
      expect(out.body).not.toContain((await clientError(lookup))?.message);
      expect(out.body).not.toContain(API_KEY);
    });
  });
});
