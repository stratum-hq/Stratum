import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Stratum, noopLogger } from "@stratum-hq/lib";
import { ValidationError } from "@stratum-hq/core";
import { getPool, closePool, runMigrations, cleanTestData, getAdminPool, getAppPool } from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

const BASE = { baseDomains: ["example.app"] };

describe("tenant by host (integration)", () => {
  let stratum: Stratum;

  const createTenant = async (slug = uniqueSlug("host")) => stratum.createTenant({ name: slug, slug });
  const subdomain = (slug: string) => `${slug.replace(/_/g, "-")}.example.app`;

  beforeAll(async () => {
    await runMigrations();
    stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool(), logger: noopLogger });
  });

  afterEach(async () => {
    await cleanTestData();
  });

  afterAll(async () => {
    await closePool();
  });

  it("resolves a subdomain of a base domain to the tenant with that slug", async () => {
    const t = await createTenant("acme_corp");

    const found = await stratum.resolveTenantByHost("Acme-Corp.example.app:443", BASE);

    expect(found).toEqual(await stratum.getTenant(t.id));
  });

  it("resolves a custom domain only after the domain is verified", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "portal.acme.com");
    expect(await stratum.resolveTenantByHost("portal.acme.com")).toBeNull();

    await stratum.verifyTenantDomain(t.id, "portal.acme.com");

    expect(await stratum.resolveTenantByHost("Portal.Acme.com.:443")).toEqual(await stratum.getTenant(t.id));
    expect((await stratum.resolveTenantByHost("portal.acme.com", BASE))?.id).toBe(t.id);
  });

  it("resolves a custom domain to the tenant that verified it, not to one that only added it", async () => {
    const other = await createTenant();
    const owner = await createTenant();
    await stratum.addTenantDomain(other.id, "acme.com");
    await stratum.addTenantDomain(owner.id, "acme.com");
    await stratum.verifyTenantDomain(owner.id, "acme.com");

    expect((await stratum.resolveTenantByHost("acme.com"))?.id).toBe(owner.id);
  });

  it("does not resolve a custom domain after it is removed", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "acme.com");
    await stratum.verifyTenantDomain(t.id, "acme.com");

    await stratum.removeTenantDomain(t.id, "acme.com");

    expect(await stratum.resolveTenantByHost("acme.com")).toBeNull();
  });

  it("returns null for each other host", async () => {
    // A tenant with the slug "a" or "b" must not make a.b.example.app resolve.
    await createTenant("a");
    await createTenant("b");

    for (const host of ["example.app", "a.b.example.app", "unknown.example.app", "127.0.0.1", "[::1]:443", ""]) {
      expect(await stratum.resolveTenantByHost(host, BASE), host).toBeNull();
    }
    // Without a base domain, a subdomain is only a custom domain that no tenant has.
    expect(await stratum.resolveTenantByHost("a.example.app")).toBeNull();
  });

  it("returns null for a pending and an archived tenant, by subdomain and by custom domain", async () => {
    const pending = await stratum.createTenant({
      name: "Pending",
      slug: uniqueSlug("host"),
      isolation_strategy: "SCHEMA_PER_TENANT",
    });
    const archived = await createTenant();
    await stratum.addTenantDomain(archived.id, "archived.com");
    await stratum.verifyTenantDomain(archived.id, "archived.com");
    await stratum.archiveTenant(archived.id);
    // The library refuses a domain for a pending tenant, so write the row directly.
    await getPool().query(
      `INSERT INTO tenant_domains (tenant_id, domain, verified_at) VALUES ($1, 'pending.com', now())`,
      [pending.id],
    );
    expect(pending.status).toBe("pending");

    for (const host of [subdomain(pending.slug), "pending.com", subdomain(archived.slug), "archived.com"]) {
      expect(await stratum.resolveTenantByHost(host, BASE), host).toBeNull();
    }
  });

  it("resolves a suspended tenant with its status, by subdomain and by custom domain", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "suspended.com");
    await stratum.verifyTenantDomain(t.id, "suspended.com");
    await stratum.suspendTenant(t.id);

    for (const host of [subdomain(t.slug), "suspended.com"]) {
      expect(await stratum.resolveTenantByHost(host, BASE), host).toMatchObject({ id: t.id, status: "suspended" });
    }
  });

  it("throws ValidationError for a base domain that is not a domain name", async () => {
    await expect(stratum.resolveTenantByHost("acme.example.app", { baseDomains: ["*.example.app"] })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});
