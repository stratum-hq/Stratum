import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import Fastify from "fastify";
import { Stratum } from "@stratum-hq/lib";
import { StratumClient, expressMiddleware, fastifyPlugin, getTenantContext, hostResolver } from "@stratum-hq/sdk";
import type { MiddlewareOptions } from "@stratum-hq/sdk";
import type { ResolvedTenantContext } from "@stratum-hq/core";
import {
  ForbiddenError,
  RegionInUseError,
  RegionNotFoundError,
  TenantArchivedError,
  TenantDomainConflictError,
  TenantDomainNotFoundError,
  TenantNotFoundError,
  TenantSuspendedError,
  ValidationError,
  WebhookNotFoundError,
} from "@stratum-hq/core";
import {
  getPool,
  closePool,
  runMigrations,
  cleanTestData,
  getAdminPool,
  getAppPool,
  useControlPlaneLogins,
} from "./helpers/db.js";
import { publishedSdk1x } from "./helpers/published-1x.js";
import { uniqueSlug } from "./helpers/fixtures.js";

// Runs the SDK against the real control-plane app over HTTP, backed by a real
// Postgres, so the /tenants/:id/context response contract is checked from both
// ends rather than against a hand-written mock.

process.env.JWT_SECRET ??= "integration-test-jwt-secret";
process.env.RATE_LIMIT_MAX = "1000";

type ControlPlaneApp = typeof import("../../control-plane/dist/app.js");
type ControlPlaneDb = typeof import("../../control-plane/dist/db/connection.js");

let app: Awaited<ReturnType<ControlPlaneApp["buildApp"]>>;
let cpDb: ControlPlaneDb;
let stratum: Stratum;
let baseUrl: string;
let parentId: string;
let childId: string;
let adminKey: string;

let restoreLogins: () => void;

describe("SDK against the real control plane (integration)", () => {
  beforeAll(async () => {
    await runMigrations();
    stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
    const cpApp: ControlPlaneApp = await import("../../control-plane/dist/app.js");
    cpDb = await import("../../control-plane/dist/db/connection.js");
    restoreLogins = useControlPlaneLogins();
    app = await cpApp.buildApp();
    app.log.level = "silent";
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app.close();
    await cpDb.closePool();
    await cleanTestData();
    await closePool();
    restoreLogins();
  });

  beforeEach(async () => {
    await cleanTestData();
    const parent = await stratum.createTenant({ name: "Parent", slug: uniqueSlug("p") });
    const child = await stratum.createTenant({ name: "Child", slug: uniqueSlug("c"), parent_id: parent.id });
    parentId = parent.id;
    childId = child.id;
    await stratum.setConfig(parent.id, "max_users", { value: 500 });
    await stratum.createPermission(parent.id, { key: "manage_users", value: true });
    const key = await stratum.createApiKey(parent.id);
    await getPool().query("UPDATE api_keys SET scopes = $2 WHERE id = $1", [
      key.id,
      ["read", "write", "admin"],
    ]);
    adminKey = key.plaintext_key;
  });

  it("serves the flat ResolvedTenantContext from GET /tenants/:id/context", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/tenants/${childId}/context`,
      headers: { "x-api-key": adminKey },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ResolvedTenantContext;
    expect(Object.keys(body).sort()).toEqual([
      "ancestry_path",
      "depth",
      "isolation_strategy",
      "resolved_config",
      "resolved_permissions",
      "tenant_id",
    ]);
    expect(body.tenant_id).toBe(childId);
    expect(body.depth).toBe(1);
    expect(body.isolation_strategy).toBe("SHARED_RLS");
    expect(typeof body.ancestry_path).toBe("string");
    expect(body.ancestry_path).toContain(parentId);
    expect((body.resolved_config["max_users"] as { value: unknown }).value).toBe(500);
    expect(body.resolved_permissions["manage_users"]?.value).toBe(true);
  });

  it("resolves the requested tenant through StratumClient.resolveTenant", async () => {
    const client = new StratumClient({ controlPlaneUrl: baseUrl, apiKey: adminKey, cache: { enabled: false } });
    const ctx = await client.resolveTenant(childId);
    expect(ctx.tenant_id).toBe(childId);
    expect(ctx.depth).toBe(1);
    expect(ctx.isolation_strategy).toBe("SHARED_RLS");
    expect((ctx.resolved_config["max_users"] as { value: unknown }).value).toBe(500);
  });

  it("binds req.tenant.tenant_id and the ALS context through the Express middleware", async () => {
    const client = new StratumClient({ controlPlaneUrl: baseUrl, apiKey: adminKey, cache: { enabled: false } });
    const mw = expressMiddleware(client);
    const req: { headers: Record<string, string>; tenant?: unknown } = {
      headers: { "x-tenant-id": childId },
    };
    let alsTenantId: string | undefined;
    let nextErr: unknown;
    await mw(req, { status: () => ({ json: () => undefined }) }, (err?: unknown) => {
      nextErr = err;
      alsTenantId = getTenantContext().tenant_id;
    });
    expect(nextErr).toBeUndefined();
    expect((req.tenant as ResolvedTenantContext).tenant_id).toBe(childId);
    expect(alsTenantId).toBe(childId);
  });

  // A scoped key cannot see past a descendant that is not active: the scope
  // check fails closed with 403 FORBIDDEN first. An operator key reaches the
  // tenant lookup, so it receives the tenant state errors.
  async function operatorKey(): Promise<{ apiKey: string }> {
    const key = await stratum.createApiKey(parentId);
    await getPool().query("UPDATE api_keys SET tenant_id = NULL, scopes = $2 WHERE id = $1", [
      key.id,
      ["read", "write", "admin"],
    ]);
    return { apiKey: key.plaintext_key };
  }

  async function operatorClient(): Promise<StratumClient> {
    return new StratumClient({ controlPlaneUrl: baseUrl, ...(await operatorKey()), cache: { enabled: false } });
  }

  it("maps a suspended tenant to TenantSuspendedError, and the middleware answers 403", async () => {
    await stratum.suspendTenant(childId);
    const client = await operatorClient();

    await expect(client.resolveTenant(childId)).rejects.toBeInstanceOf(TenantSuspendedError);

    const status = await middlewareStatus(client, childId);
    expect(status).toBe(403);
  });

  it("maps an archived tenant to TenantArchivedError, and the middleware answers 410", async () => {
    await stratum.archiveTenant(childId);
    const client = await operatorClient();

    await expect(client.resolveTenant(childId)).rejects.toBeInstanceOf(TenantArchivedError);

    const status = await middlewareStatus(client, childId);
    expect(status).toBe(410);
  });

  it("maps a scoped key's denied descendant to ForbiddenError, and the middleware answers 403", async () => {
    await stratum.suspendTenant(childId);
    const client = new StratumClient({ controlPlaneUrl: baseUrl, apiKey: adminKey, cache: { enabled: false } });

    await expect(client.resolveTenant(childId)).rejects.toBeInstanceOf(ForbiddenError);

    const status = await middlewareStatus(client, childId);
    expect(status).toBe(403);
  });

  it("answers DELETE /api/v1/tenants/:id with 204, one tenant.deleted delivery and one audit entry", async () => {
    const hook = await stratum.createWebhook({
      tenant_id: childId,
      url: "https://example.com/deleted",
      secret: "integration-test-webhook-secret",
      events: ["tenant.deleted"],
    });

    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/tenants/${childId}`,
      headers: { "x-api-key": adminKey },
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");

    await vi.waitFor(async () => expect(await stratum.listWebhookDeliveries(hook.id)).toHaveLength(1), 10_000);
    const events = await stratum.listWebhookEvents({ tenantId: childId, type: "tenant.deleted" });
    expect(events).toHaveLength(1);
    const audit = await getPool().query(
      "SELECT action FROM audit_logs WHERE resource_id = $1 AND action LIKE 'tenant.%'",
      [childId],
    );
    expect(audit.rows).toEqual([{ action: "tenant.deleted" }]);
  });

  it("answers 400 to a webhook that names the removed event tenant.purged, for create and change", async () => {
    const hook = await stratum.createWebhook({
      tenant_id: parentId,
      url: "https://example.com/hook",
      secret: "integration-test-webhook-secret",
      events: ["tenant.created"],
    });
    const requests = [
      {
        method: "POST" as const,
        url: "/api/v1/webhooks",
        payload: {
          tenant_id: parentId,
          url: "https://example.com/purged",
          secret: "integration-test-webhook-secret",
          events: ["tenant.purged"],
        },
      },
      { method: "PATCH" as const, url: `/api/v1/webhooks/${hook.id}`, payload: { events: ["tenant.purged"] } },
    ];
    for (const request of requests) {
      const res = await app.inject({ ...request, headers: { "x-api-key": adminKey } });
      expect(res.statusCode).toBe(400);
    }
    expect((await stratum.listWebhooks(parentId)).map((w) => w.events)).toEqual([["tenant.created"]]);
  });

  // The control plane rejects a JSON content type with an empty body, so these
  // body-less requests only succeed when the client omits that header (#385).
  describe("body-less requests", () => {
    it("archives a tenant through archiveTenant", async () => {
      const client = await operatorClient();
      await client.archiveTenant(childId);
      expect((await stratum.getTenant(childId, true)).status).toBe("archived");
    });

    it("archives a tenant through deleteTenant of the published 1.11 SDK", async () => {
      const { StratumClient: PublishedClient } = await publishedSdk1x();
      const { apiKey } = await operatorKey();
      const client = new PublishedClient({ controlPlaneUrl: baseUrl, apiKey, cache: { enabled: false } });
      await client.deleteTenant(childId);
      expect((await stratum.getTenant(childId, true)).status).toBe("archived");
    });

    it("maps a purge of a tenant that does not exist to TenantNotFoundError", async () => {
      const client = await operatorClient();
      await expect(client.purgeTenant("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(TenantNotFoundError);
    });

    it("purges a tenant through purgeTenant", async () => {
      const client = await operatorClient();
      await client.purgeTenant(childId);
      await expect(stratum.getTenant(childId, true)).rejects.toBeInstanceOf(TenantNotFoundError);
    });

    it("deletes a webhook through deleteWebhook", async () => {
      const hook = await stratum.createWebhook({
        tenant_id: parentId,
        url: "https://example.com/hook",
        secret: "integration-test-webhook-secret",
        events: ["tenant.created"],
      });
      const client = await operatorClient();
      await client.deleteWebhook(hook.id);
      const res = await getPool().query("SELECT 1 FROM webhooks WHERE id = $1", [hook.id]);
      expect(res.rowCount).toBe(0);
    });

    it("deletes a region through deleteRegion", async () => {
      const region = await stratum.createRegion({ display_name: "EU", slug: uniqueSlug("eu") });
      const client = await operatorClient();
      await client.deleteRegion(region.id);
      const res = await getPool().query("SELECT 1 FROM regions WHERE id = $1", [region.id]);
      expect(res.rowCount).toBe(0);
    });
  });

  it("keeps a single 'Tenant not found' prefix on a missing tenant", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";
    const client = await operatorClient();

    const err = await client.resolveTenant(missingId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TenantNotFoundError);
    expect((err as Error).message).toBe(`Tenant not found: ${missingId}`);
  });

  // Every route can answer 404, so the client maps a 404 by its error code.
  describe("404 mapping by error code", () => {
    const missingId = "00000000-0000-4000-8000-000000000000";

    it("maps a missing webhook to WebhookNotFoundError", async () => {
      const client = await operatorClient();

      const err = await client.getWebhook(missingId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WebhookNotFoundError);
      expect((err as Error).message).toBe(`Webhook not found: ${missingId}`);
    });

    it("maps a missing API key to a plain Error, not TenantNotFoundError", async () => {
      const client = new StratumClient({ controlPlaneUrl: baseUrl, apiKey: adminKey, cache: { enabled: false } });

      const err = await client.rotateApiKey(missingId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(TenantNotFoundError);
      expect((err as Error).message).toBe("API key not found or already revoked");
    });
  });

  // A route can reject a body itself or leave it to the error handler. The SDK
  // must get the issues in error.details.issues from both paths.
  describe("validation error mapping", () => {
    it("maps an invalid createTenant body to ValidationError with the issues", async () => {
      const client = await operatorClient();

      const err = await client.createTenant({ name: "No Slug" } as never).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details?.issues).toEqual([
        { path: ["slug"], message: expect.any(String), code: "invalid_type" },
      ]);
    });

    it("maps an invalid createRegion body to ValidationError with the issues", async () => {
      const client = await operatorClient();

      const err = await client.createRegion({ display_name: "EU", slug: "Not A Slug" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details?.issues).toEqual([
        { path: ["slug"], message: expect.any(String), code: "invalid_format" },
      ]);
    });
  });

  describe("region error mapping", () => {
    it("maps a missing region to RegionNotFoundError", async () => {
      const missingId = "00000000-0000-4000-8000-000000000000";
      const client = await operatorClient();

      const err = await client.deleteRegion(missingId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RegionNotFoundError);
      expect((err as Error).message).toBe(`Region not found: ${missingId}`);
    });

    it("maps the deletion of a region in use to RegionInUseError", async () => {
      const region = await stratum.createRegion({ display_name: "InUse", slug: uniqueSlug("inuse") });
      await stratum.migrateRegion(childId, region.id);
      const client = await operatorClient();

      const err = await client.deleteRegion(region.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RegionInUseError);
      expect((err as RegionInUseError).details).toEqual({ region_id: region.id });
    });
  });

  describe("custom domains and the tenant by host", () => {
    async function scopedClient(tenantId: string): Promise<StratumClient> {
      const key = await stratum.createApiKey(tenantId);
      await getPool().query("UPDATE api_keys SET scopes = $2 WHERE id = $1", [key.id, ["read", "write", "admin"]]);
      return new StratumClient({ controlPlaneUrl: baseUrl, apiKey: key.plaintext_key });
    }

    it("adds, lists, verifies, resolves and removes a domain through the SDK", async () => {
      const operator = await operatorClient();
      const scoped = await scopedClient(parentId);
      const host = `${uniqueSlug("d").replace(/_/g, "-")}.example.com`;

      const added = await scoped.addTenantDomain(childId, host.toUpperCase());
      expect(added).toMatchObject({ tenant_id: childId, domain: host, verified_at: null });
      expect(await scoped.listTenantDomains(childId)).toEqual([added]);
      await expect(scoped.addTenantDomain(childId, host)).rejects.toBeInstanceOf(TenantDomainConflictError);
      await expect(scoped.resolveTenantByHost(host)).resolves.toBeNull();

      const verified = await operator.verifyTenantDomain(childId, host);
      expect(verified.verified_at).toEqual(expect.any(String));
      expect((await scoped.resolveTenantByHost(`${host.toUpperCase()}:443`))?.id).toBe(childId);

      await scoped.removeTenantDomain(childId, host);
      await expect(scoped.resolveTenantByHost(host)).resolves.toBeNull();
      await expect(scoped.removeTenantDomain(childId, host)).rejects.toBeInstanceOf(TenantDomainNotFoundError);

      const audit = await getPool().query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE tenant_id = $1 AND resource_type = 'tenant_domain' ORDER BY created_at",
        [childId],
      );
      expect(audit.rows.map((row) => row.action)).toEqual([
        "tenant_domain.added",
        "tenant_domain.verified",
        "tenant_domain.removed",
      ]);
    });

    it("refuses verify for a tenant-scoped admin key, and the domain stays unverified", async () => {
      const scoped = await scopedClient(parentId);
      await scoped.addTenantDomain(childId, "unverified.example.com");

      await expect(scoped.verifyTenantDomain(childId, "unverified.example.com")).rejects.toBeInstanceOf(ForbiddenError);
      expect((await stratum.listTenantDomains(childId))[0].verified_at).toBeNull();
    });

    it("gives a sibling key 403 on the :id routes and no tenant by host", async () => {
      const sibling = await stratum.createTenant({ name: "Sibling", slug: uniqueSlug("s"), parent_id: parentId });
      const client = await scopedClient(sibling.id);
      await stratum.addTenantDomain(childId, "child.example.com");
      await stratum.verifyTenantDomain(childId, "child.example.com");

      await expect(client.listTenantDomains(childId)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(client.addTenantDomain(childId, "other.example.com")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(client.verifyTenantDomain(childId, "child.example.com")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(client.removeTenantDomain(childId, "child.example.com")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(client.resolveTenantByHost("child.example.com")).resolves.toBeNull();

      const key = await stratum.createApiKey(sibling.id);
      const get = async (host: string) => {
        const res = await app.inject({
          method: "GET",
          url: `/api/v1/tenants/by-host?host=${host}`,
          headers: { "x-api-key": key.plaintext_key },
        });
        return [res.statusCode, res.body];
      };
      expect(await get("child.example.com")).toEqual(await get("unknown.example.com"));
      expect((await get("child.example.com"))[0]).toBe(404);
    });

    it("resolves a subdomain of a base domain, also for a suspended tenant", async () => {
      const client = await scopedClient(parentId);
      const slug = (await stratum.getTenant(childId)).slug;
      const host = `${slug.replace(/_/g, "-")}.localhost:3000`;
      await stratum.suspendTenant(childId);

      const found = await client.resolveTenantByHost(host, { baseDomains: ["localhost"] });
      expect(found).toMatchObject({ id: childId, status: "suspended" });
      await expect(client.resolveTenantByHost(host, { baseDomains: ["app"] })).rejects.toBeInstanceOf(ValidationError);
    });

    it("verifies and removes a domain with 253 characters", async () => {
      const operator = await operatorClient();
      const domain = `${`${"a".repeat(63)}.`.repeat(3)}${"b".repeat(61)}`;
      expect(domain).toHaveLength(253);

      await operator.addTenantDomain(childId, domain);
      expect((await operator.verifyTenantDomain(childId, domain)).domain).toBe(domain);
      await operator.removeTenantDomain(childId, domain);
      expect(await operator.listTenantDomains(childId)).toEqual([]);
    });

    it("answers 409 when a second tenant verifies the domain", async () => {
      const operator = await operatorClient();
      for (const id of [parentId, childId]) await operator.addTenantDomain(id, "taken.example.com");
      await operator.verifyTenantDomain(parentId, "taken.example.com");

      await expect(operator.verifyTenantDomain(childId, "taken.example.com")).rejects.toBeInstanceOf(
        TenantDomainConflictError,
      );
    });
  });

  it("maps a purge by a key without the admin scope to ForbiddenError", async () => {
    const key = await stratum.createApiKey(parentId);
    await getPool().query("UPDATE api_keys SET scopes = $2 WHERE id = $1", [key.id, ["read", "write"]]);
    const client = new StratumClient({ controlPlaneUrl: baseUrl, apiKey: key.plaintext_key, cache: { enabled: false } });

    await expect(client.purgeTenant(childId)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await stratum.getTenant(childId)).id).toBe(childId);
  });

  describe("hostResolver on real servers", () => {
    type Start = (
      client: StratumClient,
      options: MiddlewareOptions,
    ) => Promise<{ port: number; close: () => Promise<unknown> }>;

    const startExpress: Start = async (client, options) => {
      const app = express();
      app.set("env", "test");
      app.use(expressMiddleware(client, options));
      app.get("/", (req, res) => {
        res.json({ tenant_id: (req as unknown as { tenant: ResolvedTenantContext }).tenant.tenant_id });
      });
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      return {
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((resolve) => server.close(resolve)),
      };
    };

    const startFastify: Start = async (client, options) => {
      const server = Fastify();
      // The typecheck of this file also checks that register() accepts fastifyPlugin.
      await server.register(fastifyPlugin, { client, ...options });
      server.get("/", async (request) => ({
        tenant_id: (request as unknown as { tenant: ResolvedTenantContext }).tenant.tenant_id,
      }));
      await server.listen({ port: 0, host: "127.0.0.1" });
      return { port: (server.server.address() as AddressInfo).port, close: () => server.close() };
    };

    it.each([
      ["Express", startExpress],
      ["Fastify", startFastify],
    ])("sets the tenant from the Host header in %s", async (_name, start) => {
      for (const [tenantId, domain] of [[childId, "child.example.com"], [parentId, "parent.example.com"]]) {
        await stratum.addTenantDomain(tenantId, domain);
        await stratum.verifyTenantDomain(tenantId, domain);
      }
      const client = await operatorClient();
      const server = await start(client, { tenantHeader: false, resolvers: [hostResolver(client)] });

      // node:http, because fetch does not let a caller set the Host header.
      const get = (headers: Record<string, string> | string[]) =>
        new Promise<{ status: number; body: unknown }>((resolve, reject) => {
          http
            .get({ host: "127.0.0.1", port: server.port, path: "/", headers, agent: false }, (res) => {
              let text = "";
              res.on("data", (chunk) => (text += chunk));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
            })
            .on("error", reject);
        });

      try {
        const spoofed = { "x-tenant-id": parentId, "x-forwarded-host": "parent.example.com" };
        expect(await get({ host: "child.example.com:8443", ...spoofed })).toEqual({
          status: 200,
          body: { tenant_id: childId },
        });
        // Node keeps the first of two Host headers.
        expect(await get(["Host", "child.example.com", "Host", "parent.example.com"])).toEqual({
          status: 200,
          body: { tenant_id: childId },
        });
        expect(await get({ host: "unknown.example.com", ...spoofed })).toMatchObject({
          status: 400,
          body: { error: { code: "MISSING_TENANT" } },
        });

        await stratum.suspendTenant(childId);
        expect(await get({ host: "child.example.com" })).toMatchObject({
          status: 403,
          body: { error: { code: "TENANT_SUSPENDED" } },
        });
      } finally {
        await server.close();
      }
    });
  });

  it("gives each form of a host the same answer with and without the cache of hostResolver", async () => {
    await stratum.addTenantDomain(childId, "cached.example.com");
    await stratum.verifyTenantDomain(childId, "cached.example.com");
    const client = await operatorClient();
    const cached = hostResolver(client, { cache: { ttlMs: 60_000 } });
    const uncached = hostResolver(client, { cache: { enabled: false } });
    const resolve = (resolver: typeof cached, host: string) => resolver.resolve({ headers: { host } });

    for (const host of [
      "cached.example.com",
      "CACHED.Example.com:443",
      "cached.example.com.",
      "cached.example.com.:80",
      "cached.example.com:",
      "cached.example.com..",
      "cached.example.com:80.",
      "cached.example.com:80:90",
      "cached.example.com\0",
      " cached.example.com",
      "cached.example.com.evil.com",
      "cached.exampl\u00e9.com",
    ]) {
      expect([host, await resolve(cached, host)]).toEqual([host, await resolve(uncached, host)]);
    }

    await stratum.removeTenantDomain(childId, "cached.example.com");
    expect(await resolve(cached, "cached.example.com")).toBe(childId);
    expect(await resolve(uncached, "cached.example.com")).toBeNull();
  });
});

/** Run the Express middleware for one tenant and return the status it sent, if any. */
async function middlewareStatus(client: StratumClient, tenantId: string): Promise<number | undefined> {
  const mw = expressMiddleware(client);
  let status: number | undefined;
  let nextErr: unknown;
  await mw(
    { headers: { "x-tenant-id": tenantId } },
    { status: (code: number) => { status = code; return { json: () => undefined }; } },
    (err?: unknown) => { nextErr = err; },
  );
  expect(nextErr).toBeUndefined();
  return status;
}
