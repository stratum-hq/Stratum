import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { Stratum } from "@stratum-hq/lib";
import type { AuditContext } from "@stratum-hq/core";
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
 * Webhook URLs and region control-plane URLs in audit payloads, against real
 * Postgres: audit rows keep scheme and host plus a short fingerprint of the
 * path (`scheme://host/#fp=<12 hex>`), and drop credentials, path, query
 * string and fragment.
 */
/** First 12 hex characters of sha256(path), the documented audit fingerprint. */
const fp = (p: string) => crypto.createHash("sha256").update(p, "utf8").digest("hex").slice(0, 12);

const SECRETS = [
  "chat-path-secret-9f3e",
  "ops-secret-4b1c",
  "hook-user-3c7d",
  "hook-pass-81c2",
  "hook-query-secret-5e9a",
  "hook-frag-secret-11b0",
  "cp-user-6a2e",
  "cp-pass-7f1a",
  "cp-query-secret-0d93",
];

describe("URL credential redaction in audit_logs (integration)", () => {
  let stratum: Stratum;
  const actor: AuditContext = { actor_id: "url-actor", actor_type: "api_key" };

  beforeAll(async () => {
    await runMigrations();
    stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
  });

  beforeEach(() => {
    // Webhook URL validation resolves the host; keep it off the network.
    vi.spyOn(dns, "resolve4").mockResolvedValue(["93.184.216.34"]);
    vi.spyOn(dns, "resolve6").mockRejectedValue(new Error("ENODATA"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanTestData();
  });

  afterAll(async () => {
    await closePool();
  });

  async function auditRows(resourceType: string, resourceId: string) {
    const res = await getPool().query<{ action: string; before_state: unknown; after_state: Record<string, unknown> }>(
      `SELECT action, before_state, after_state FROM audit_logs
       WHERE resource_type = $1 AND resource_id = $2 ORDER BY created_at`,
      [resourceType, resourceId],
    );
    return res.rows;
  }

  it("records webhook URLs in audit_logs without credentials, query string or fragment", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("urlwh") });
    const webhook = await stratum.createWebhook(
      {
        tenant_id: t.id,
        url: "https://hook-user-3c7d:hook-pass-81c2@hooks.example.test/in/abc?token=hook-query-secret-5e9a#hook-frag-secret-11b0",
        secret: "webhook-signing-secret-000",
        events: ["tenant.created"],
      },
      actor,
    );
    await stratum.updateWebhook(
      webhook.id,
      { url: "https://hooks.example.test/in/def?token=hook-query-secret-5e9a" },
      actor,
    );

    const rows = await auditRows("webhook", webhook.id);
    expect(rows.map((r) => r.action)).toEqual(["webhook.created", "webhook.updated"]);
    const serialized = JSON.stringify(rows);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(rows[0].after_state.url).toBe(`https://hooks.example.test/#fp=${fp("/in/abc")}`);
    expect(rows[0].after_state.events).toEqual(["tenant.created"]);
    expect(rows[1].after_state.url).toBe(`https://hooks.example.test/#fp=${fp("/in/def")}`);
  });

  it("does not record a webhook URL path, which some providers use to carry the secret", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("urlpath") });
    const webhook = await stratum.createWebhook(
      {
        tenant_id: t.id,
        url: "https://hooks.chat.example.test/services/T0001/B0002/chat-path-secret-9f3e",
        secret: "webhook-signing-secret-001",
        events: ["tenant.created"],
      },
      actor,
    );
    const rows = await auditRows("webhook", webhook.id);
    expect(JSON.stringify(rows)).not.toContain("chat-path-secret-9f3e");
    expect(rows[0].after_state.url).toBe(
      `https://hooks.chat.example.test/#fp=${fp("/services/T0001/B0002/chat-path-secret-9f3e")}`,
    );
  });

  it("records region control_plane_url in audit_logs without its query and path", async () => {
    const region = await stratum.createRegion(
      {
        display_name: "EU",
        slug: uniqueSlug("urlrg"),
        control_plane_url: "https://cp.example.test:8443/api?key=cp-query-secret-0d93",
      },
      actor,
    );
    await stratum.updateRegion(
      region.id,
      { control_plane_url: "https://cp2.example.test/api?key=cp-query-secret-0d93" },
      actor,
    );

    const rows = await auditRows("region", region.id);
    expect(rows.map((r) => r.action)).toEqual(["region.created", "region.updated"]);
    const serialized = JSON.stringify(rows);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(rows[0].after_state.control_plane_url).toBe(`https://cp.example.test:8443/#fp=${fp("/api")}`);
    expect(rows[1].after_state.control_plane_url).toBe(`https://cp2.example.test/#fp=${fp("/api")}`);
  });

  it("refuses a region URL with credentials or without a host, and stores nothing", async () => {
    const region = await stratum.createRegion({ display_name: "Plain", slug: uniqueSlug("urlpl") }, actor);
    for (const control_plane_url of [
      "https://cp-user-6a2e:cp-pass-7f1a@cp.example.test:8443/api",
      "mailto:ops-secret-4b1c@example.test",
    ]) {
      const slug = uniqueSlug("urlno");
      await expect(stratum.createRegion({ display_name: "No", slug, control_plane_url }, actor)).rejects.toMatchObject({
        name: "ValidationError",
      });
      expect((await stratum.listRegions()).map((r) => r.slug)).not.toContain(slug);
      await expect(stratum.updateRegion(region.id, { control_plane_url }, actor)).rejects.toMatchObject({
        name: "ValidationError",
      });
    }
    const rows = await auditRows("region", region.id);
    expect(rows.map((r) => r.action)).toEqual(["region.created"]);
  });
});
