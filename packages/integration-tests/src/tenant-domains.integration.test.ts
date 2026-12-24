import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Stratum, noopLogger } from "@stratum-hq/lib";
import {
  TenantArchivedError,
  TenantDomainConflictError,
  TenantDomainNotFoundError,
  TenantNotFoundError,
  TenantSuspendedError,
  ValidationError,
} from "@stratum-hq/core";
import { getPool, closePool, runMigrations, cleanTestData, getAdminPool, getAppPool } from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

describe("tenant domains (integration)", () => {
  let stratum: Stratum;

  const createTenant = async () => {
    const slug = uniqueSlug("dom");
    return stratum.createTenant({ name: slug, slug });
  };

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

  it("adds an unverified domain in lower case and without a final dot", async () => {
    const t = await createTenant();

    const added = await stratum.addTenantDomain(t.id, "Portal.Acme.COM.");

    expect(added).toMatchObject({ tenant_id: t.id, domain: "portal.acme.com", verified_at: null });
    expect(added.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(added.created_at).toISOString()).toBe(added.created_at);
  });

  it("refuses a name that is not a domain name", async () => {
    const t = await createTenant();

    await expect(stratum.addTenantDomain(t.id, "*.acme.com")).rejects.toBeInstanceOf(ValidationError);
    expect(await stratum.listTenantDomains(t.id)).toEqual([]);
  });

  it("refuses a domain that the tenant already has", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "acme.com");

    await expect(stratum.addTenantDomain(t.id, "ACME.com")).rejects.toBeInstanceOf(TenantDomainConflictError);
  });

  it("lists verified and unverified domains in the order of domain", async () => {
    const t = await createTenant();
    for (const d of ["c.example.com", "a.example.com", "b.example.com"]) await stratum.addTenantDomain(t.id, d);
    await stratum.verifyTenantDomain(t.id, "b.example.com");

    const list = await stratum.listTenantDomains(t.id);

    expect(list.map((d) => [d.domain, d.verified_at !== null])).toEqual([
      ["a.example.com", false],
      ["b.example.com", true],
      ["c.example.com", false],
    ]);
  });

  it("does not list the domains of the parent for a child tenant", async () => {
    const parent = await createTenant();
    const child = await stratum.createTenant({ name: "Child", slug: uniqueSlug("dom_child"), parent_id: parent.id });
    await stratum.addTenantDomain(parent.id, "parent.example.com");

    expect(await stratum.listTenantDomains(child.id)).toEqual([]);
  });

  it("keeps the first verification time when a verified domain is verified again", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "acme.com");
    const first = await stratum.verifyTenantDomain(t.id, "Acme.com.");

    const second = await stratum.verifyTenantDomain(t.id, "acme.com");

    expect(first.verified_at).not.toBeNull();
    expect(second).toEqual(first);
  });

  it("lets a second tenant add but not verify a verified domain, without naming the first tenant", async () => {
    const a = await createTenant();
    const b = await createTenant();
    await stratum.addTenantDomain(a.id, "acme.com");
    await stratum.verifyTenantDomain(a.id, "acme.com");
    await stratum.addTenantDomain(b.id, "acme.com");

    const error = await stratum.verifyTenantDomain(b.id, "acme.com").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TenantDomainConflictError);
    expect(JSON.stringify((error as TenantDomainConflictError).toJSON())).not.toContain(a.id);
    expect((await stratum.listTenantDomains(b.id))[0].verified_at).toBeNull();
  });

  it("lets exactly one of two tenants verify one domain in parallel", async () => {
    const a = await createTenant();
    const b = await createTenant();
    for (let round = 0; round < 10; round++) {
      const domain = `round${round}.example.com`;
      await stratum.addTenantDomain(a.id, domain);
      await stratum.addTenantDomain(b.id, domain);

      const results = await Promise.allSettled([
        stratum.verifyTenantDomain(a.id, domain),
        stratum.verifyTenantDomain(b.id, domain),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(rejected?.reason).toBeInstanceOf(TenantDomainConflictError);
    }
  });

  it("removes a domain", async () => {
    const t = await createTenant();
    await stratum.addTenantDomain(t.id, "acme.com");

    await stratum.removeTenantDomain(t.id, "ACME.com.");

    expect(await stratum.listTenantDomains(t.id)).toEqual([]);
  });

  it("refuses to verify or remove a domain that the tenant does not have", async () => {
    const a = await createTenant();
    const b = await createTenant();
    await stratum.addTenantDomain(a.id, "acme.com");

    await expect(stratum.verifyTenantDomain(b.id, "acme.com")).rejects.toBeInstanceOf(TenantDomainNotFoundError);
    await expect(stratum.removeTenantDomain(b.id, "acme.com")).rejects.toBeInstanceOf(TenantDomainNotFoundError);
    expect(await stratum.listTenantDomains(a.id)).toHaveLength(1);
  });

  it("refuses each function for a tenant that does not exist", async () => {
    const id = "00000000-0000-4000-8000-000000000000";

    await expect(stratum.addTenantDomain(id, "acme.com")).rejects.toBeInstanceOf(TenantNotFoundError);
    await expect(stratum.verifyTenantDomain(id, "acme.com")).rejects.toBeInstanceOf(TenantNotFoundError);
    await expect(stratum.removeTenantDomain(id, "acme.com")).rejects.toBeInstanceOf(TenantNotFoundError);
    await expect(stratum.listTenantDomains(id)).rejects.toBeInstanceOf(TenantNotFoundError);
  });

  it("refuses add and verify, but not list and remove, for a suspended or archived tenant", async () => {
    const suspended = await createTenant();
    const archived = await createTenant();
    for (const t of [suspended, archived]) await stratum.addTenantDomain(t.id, `${t.slug.replace(/_/g, "-")}.com`);
    await stratum.suspendTenant(suspended.id);
    await stratum.archiveTenant(archived.id);

    for (const [t, expected] of [[suspended, TenantSuspendedError], [archived, TenantArchivedError]] as const) {
      const domain = `${t.slug.replace(/_/g, "-")}.com`;
      await expect(stratum.addTenantDomain(t.id, "other.com")).rejects.toBeInstanceOf(expected);
      await expect(stratum.verifyTenantDomain(t.id, domain)).rejects.toBeInstanceOf(expected);
      expect(await stratum.listTenantDomains(t.id)).toHaveLength(1);
      await stratum.removeTenantDomain(t.id, domain);
      expect(await stratum.listTenantDomains(t.id)).toEqual([]);
    }
  });

  describe("audit, export and purge", () => {
    const audit = { actor_id: "domain-admin", actor_type: "system" as const };

    /** The audit entries of the custom domains of one tenant, oldest first. */
    const domainEntries = async (tenantId: string) =>
      (await stratum.queryAuditLogs({ tenant_id: tenantId, resource_type: "tenant_domain" })).reverse();

    const rowCount = async (tenantId: string) =>
      (await getPool().query("SELECT COUNT(*)::int AS n FROM tenant_domains WHERE tenant_id = $1", [tenantId])).rows[0].n;

    it("writes one audit entry for each of add, verify and remove", async () => {
      const t = await createTenant();

      const added = await stratum.addTenantDomain(t.id, "Acme.com.", audit);
      const verified = await stratum.verifyTenantDomain(t.id, "acme.com", audit);
      await stratum.removeTenantDomain(t.id, "ACME.com", audit);

      const entries = await domainEntries(t.id);
      const unverified = { domain: "acme.com", verified_at: null };
      const done = { domain: "acme.com", verified_at: verified.verified_at };
      expect(entries.map((e) => [e.action, e.before_state, e.after_state])).toEqual([
        ["tenant_domain.added", null, unverified],
        ["tenant_domain.verified", null, done],
        ["tenant_domain.removed", done, null],
      ]);
      for (const e of entries) {
        expect(e).toMatchObject({ actor_id: "domain-admin", resource_id: added.id, tenant_id: t.id });
      }
    });

    it("writes no audit entry when the caller passes no audit context", async () => {
      const t = await createTenant();

      await stratum.addTenantDomain(t.id, "acme.com");
      await stratum.verifyTenantDomain(t.id, "acme.com");
      await stratum.removeTenantDomain(t.id, "acme.com");

      expect(await domainEntries(t.id)).toEqual([]);
    });

    it("writes no audit entry when a verified domain is verified again", async () => {
      const t = await createTenant();
      await stratum.addTenantDomain(t.id, "acme.com");
      await stratum.verifyTenantDomain(t.id, "acme.com");

      await stratum.verifyTenantDomain(t.id, "acme.com", audit);

      expect(await domainEntries(t.id)).toEqual([]);
    });

    it("writes one audit entry when two calls verify one domain of one tenant in parallel", async () => {
      const t = await createTenant();
      for (let round = 0; round < 10; round++) {
        const domain = `round${round}.example.com`;
        await stratum.addTenantDomain(t.id, domain);

        const [first, second] = await Promise.all([
          stratum.verifyTenantDomain(t.id, domain, audit),
          stratum.verifyTenantDomain(t.id, domain, audit),
        ]);

        expect(second).toEqual(first);
        expect(await domainEntries(t.id)).toHaveLength(round + 1);
      }
    });

    it("writes no audit entry for a call that fails", async () => {
      const a = await createTenant();
      const b = await createTenant();
      await stratum.addTenantDomain(a.id, "acme.com");
      await stratum.verifyTenantDomain(a.id, "acme.com");
      await stratum.addTenantDomain(b.id, "acme.com");

      await expect(stratum.addTenantDomain(b.id, "acme.com", audit)).rejects.toBeInstanceOf(TenantDomainConflictError);
      await expect(stratum.addTenantDomain(b.id, "*.acme.com", audit)).rejects.toBeInstanceOf(ValidationError);
      await expect(stratum.verifyTenantDomain(b.id, "acme.com", audit)).rejects.toBeInstanceOf(TenantDomainConflictError);
      await expect(stratum.verifyTenantDomain(b.id, "other.com", audit)).rejects.toBeInstanceOf(TenantDomainNotFoundError);
      await expect(stratum.removeTenantDomain(b.id, "other.com", audit)).rejects.toBeInstanceOf(TenantDomainNotFoundError);

      const all = await stratum.queryAuditLogs({ resource_type: "tenant_domain" });
      expect(all).toEqual([]);
    });

    it("exports the domains of the tenant and no other domains", async () => {
      const a = await createTenant();
      const b = await createTenant();
      await stratum.addTenantDomain(a.id, "a.example.com");
      await stratum.addTenantDomain(b.id, "b.example.com");

      const data = await stratum.exportTenantData(a.id);

      expect(data.tenant_domains).toMatchObject([{ tenant_id: a.id, domain: "a.example.com" }]);
    });

    it("keeps no domain row of a purged tenant", async () => {
      const a = await createTenant();
      const b = await createTenant();
      await stratum.addTenantDomain(a.id, "a.example.com", audit);
      await stratum.verifyTenantDomain(a.id, "a.example.com", audit);
      await stratum.addTenantDomain(b.id, "b.example.com");

      await stratum.purgeTenant(a.id);

      expect(await rowCount(a.id)).toBe(0);
      expect(await rowCount(b.id)).toBe(1);
      expect(await domainEntries(a.id)).toEqual([]);
    });
  });
});
