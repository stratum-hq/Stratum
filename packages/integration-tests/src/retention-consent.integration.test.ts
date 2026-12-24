import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { Stratum, withClient } from "@stratum-hq/lib";
import { PermissionMode, RevocationMode } from "@stratum-hq/core";
import {
  getPool,
  closePool,
  runMigrations,
  cleanTestData,
  getAdminPool,
  getAppPool,
} from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

/**
 * Data-retention cutoff and consent lifecycle against real Postgres: time-based
 * DELETEs over real created_at values, the consent ON CONFLICT upsert with its
 * expires_at > now() predicate, and the Article 20 export assembling rows from
 * many tables. gdpr-purge.integration.test.ts covers the purge itself; this
 * file covers the parts it does not.
 */
describe("retention + consent (integration)", () => {
  let stratum: Stratum;

  beforeAll(async () => {
    await runMigrations();
    stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
  });

  afterEach(async () => {
    await cleanTestData();
  });

  afterAll(async () => {
    await closePool();
  });

  /** Insert a root tenant directly (no event emission) for retention fixtures. */
  async function rawTenant(slug: string): Promise<string> {
    const r = await getPool().query<{ id: string }>(
      `INSERT INTO tenants (name, slug, ancestry_path, depth) VALUES ($1, $2, '/', 0) RETURNING id`,
      [slug, slug],
    );
    return r.rows[0].id;
  }

  it("purgeExpiredData deletes rows older than the cutoff and keeps recent ones", async () => {
    const tid = await rawTenant(uniqueSlug("ret"));

    await withClient(getPool(), async (c) => {
      // audit logs: one old, one recent
      await c.query(
        `INSERT INTO audit_logs (actor_id, actor_type, action, resource_type, tenant_id, created_at)
         VALUES ('a','system','x','y',$1, now() - interval '100 days'),
                ('a','system','x','y',$1, now())`,
        [tid],
      );
      // webhook + events (old/recent) + deliveries (old/recent)
      const wh = await c.query<{ id: string }>(
        `INSERT INTO webhooks (tenant_id, url, secret_hash) VALUES ($1,'https://example.com/h','h') RETURNING id`,
        [tid],
      );
      const evOld = await c.query<{ id: string }>(
        `INSERT INTO webhook_events (type, tenant_id, created_at) VALUES ('e',$1, now() - interval '100 days') RETURNING id`,
        [tid],
      );
      const evNew = await c.query<{ id: string }>(
        `INSERT INTO webhook_events (type, tenant_id, created_at) VALUES ('e',$1, now()) RETURNING id`,
        [tid],
      );
      await c.query(
        `INSERT INTO webhook_deliveries (webhook_id, event_id, created_at) VALUES ($1,$2, now() - interval '100 days')`,
        [wh.rows[0].id, evOld.rows[0].id],
      );
      await c.query(
        `INSERT INTO webhook_deliveries (webhook_id, event_id, created_at) VALUES ($1,$2, now())`,
        [wh.rows[0].id, evNew.rows[0].id],
      );
    });

    const result = await stratum.purgeExpiredData(30);
    // One old delivery + one old event + one old audit row.
    expect(result.deleted_count).toBe(3);

    const counts = await getPool().query<{ tbl: string; n: string }>(
      `SELECT 'audit' AS tbl, COUNT(*)::text AS n FROM audit_logs WHERE tenant_id = $1
       UNION ALL SELECT 'events', COUNT(*)::text FROM webhook_events WHERE tenant_id = $1
       UNION ALL SELECT 'deliveries', COUNT(*)::text FROM webhook_deliveries
                 WHERE webhook_id IN (SELECT id FROM webhooks WHERE tenant_id = $1)`,
      [tid],
    );
    const byTbl = Object.fromEntries(counts.rows.map((r) => [r.tbl, r.n]));
    expect(byTbl).toEqual({ audit: "1", events: "1", deliveries: "1" });
  });

  it("grants, upserts, and revokes consent; getActiveConsent reflects each state", async () => {
    const t = await stratum.createTenant({
      name: "T",
      slug: uniqueSlug("con"),
    });

    await stratum.grantConsent(t.id, {
      subject_id: "subj-1",
      purpose: "marketing",
    });
    expect(
      await stratum.getActiveConsent(t.id, "subj-1", "marketing"),
    ).not.toBeNull();

    // Re-granting the same (subject, purpose) upserts: one row, not two.
    await stratum.grantConsent(t.id, {
      subject_id: "subj-1",
      purpose: "marketing",
    });
    expect(await stratum.listConsent(t.id, "subj-1")).toHaveLength(1);

    // Revoke flips it inactive.
    expect(await stratum.revokeConsent(t.id, "subj-1", "marketing")).toBe(true);
    expect(
      await stratum.getActiveConsent(t.id, "subj-1", "marketing"),
    ).toBeNull();
    const listed = await stratum.listConsent(t.id, "subj-1");
    expect(listed[0].granted).toBe(false);
    expect(listed[0].revoked_at).not.toBeNull();
  });

  it("audits a revocation with the subject and purpose, and only when a consent was revoked", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("caud") });
    const actor = { actor_id: "admin-1", actor_type: "system" as const };
    await stratum.grantConsent(t.id, { subject_id: "subj-1", purpose: "marketing" });

    expect(await stratum.revokeConsent(t.id, "someone-else", "marketing", actor)).toBe(false);
    expect(await stratum.revokeConsent(t.id, "subj-1", "marketing", actor)).toBe(true);

    const entries = await stratum.queryAuditLogs({ tenant_id: t.id, action: "consent.revoked", limit: 50 });
    expect(entries.map((e) => e.after_state)).toEqual([{ subject_id: "subj-1", purpose: "marketing" }]);
  });

  it("treats an expired consent as inactive via the expires_at > now() predicate", async () => {
    const t = await stratum.createTenant({
      name: "T",
      slug: uniqueSlug("cexp"),
    });

    const past = new Date(Date.now() - 86_400_000).toISOString();
    await stratum.grantConsent(t.id, {
      subject_id: "s",
      purpose: "analytics",
      expires_at: past,
    });
    expect(await stratum.getActiveConsent(t.id, "s", "analytics")).toBeNull();

    const future = new Date(Date.now() + 86_400_000).toISOString();
    await stratum.grantConsent(t.id, {
      subject_id: "s",
      purpose: "analytics",
      expires_at: future,
    });
    expect(
      await stratum.getActiveConsent(t.id, "s", "analytics"),
    ).not.toBeNull();
  });

  it("exports config, permissions, and consent for portability (Article 20)", async () => {
    const t = await stratum.createTenant({
      name: "T",
      slug: uniqueSlug("exp"),
    });
    await stratum.setConfig(t.id, "k", {
      value: "v",
      locked: false,
      sensitive: false,
    });
    await stratum.createPermission(t.id, {
      key: "p",
      value: true,
      mode: PermissionMode.INHERITED,
      revocation_mode: RevocationMode.CASCADE,
    });
    await stratum.grantConsent(t.id, {
      subject_id: "s",
      purpose: "data_processing",
    });

    const data = await stratum.exportTenantData(t.id);
    expect((data.config_entries as unknown[]).length).toBe(1);
    expect((data.permission_policies as unknown[]).length).toBe(1);
    expect((data.consent_records as unknown[]).length).toBe(1);
  });

  it("exports usage events, roles, principal roles and ABAC policies of the tenant only", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("exp") });
    const other = await stratum.createTenant({ name: "O", slug: uniqueSlug("exo") });
    for (const { id } of [other, t]) {
      await stratum.recordUsage(id, { metric: "api.calls", quantity: 3 });
      await stratum.createAbacPolicy(id, {
        name: "docs", resource_type: "document", action: "read", effect: "allow", conditions: [],
      });
      const role = await stratum.createRole({ name: "editor", scopes: ["read"], tenant_id: id });
      await stratum.assignRole("user", `user-of-${id}`, role.id, id);
    }

    const data = await stratum.exportTenantData(t.id);
    expect(data.usage_events).toMatchObject([{ tenant_id: t.id, metric: "api.calls" }]);
    expect(data.abac_policies).toMatchObject([{ tenant_id: t.id, name: "docs" }]);
    expect(data.roles).toMatchObject([{ tenant_id: t.id, name: "editor" }]);
    expect(data.principal_roles).toMatchObject([{ principal_type: "user", principal_id: `user-of-${t.id}` }]);
  });

  it("marks sensitive config values as withheld in the export, also in webhook events", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("exs") });
    await stratum.setConfig(t.id, "secret", { value: "s3cret", sensitive: true });
    await stratum.setConfig(t.id, "plain", { value: "visible" });
    const stored = await getPool().query<{ value: string }>(
      `SELECT value FROM config_entries WHERE tenant_id = $1 AND key = 'secret'`,
      [t.id],
    );
    // The config.updated events are written in the background.
    await vi.waitFor(async () => {
      const events = (await stratum.exportTenantData(t.id)).webhook_events as { type: string }[];
      expect(events.filter((e) => e.type === "config.updated")).toHaveLength(2);
    });

    const data = await stratum.exportTenantData(t.id);
    const entries = data.config_entries as { key: string }[];
    expect(entries.find((e) => e.key === "secret")).toMatchObject({ value: null, sensitive: true, masked: true });
    expect(entries.find((e) => e.key === "plain")).toMatchObject({ value: "visible" });
    expect(entries.find((e) => e.key === "plain")).not.toHaveProperty("masked");
    expect(JSON.stringify(data)).not.toContain(stored.rows[0].value);
  });
});
