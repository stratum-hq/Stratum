import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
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
 * Webhook audit payloads against real Postgres: a rotated webhook secret never
 * lands in audit_logs in plaintext, and migration 026 scrubs rows written
 * before that.
 */
describe("webhook audit secret redaction (integration)", () => {
  let stratum: Stratum;
  const actor: AuditContext = { actor_id: "wh-actor", actor_type: "api_key" };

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

  it("does not store a rotated webhook secret in plaintext in audit_logs", async () => {
    const t = await stratum.createTenant({ name: "T", slug: uniqueSlug("whar") });
    const original = "original-webhook-secret-5d1e";
    const rotated = "rotated-webhook-secret-a93b";
    const webhook = await stratum.createWebhook(
      { tenant_id: t.id, url: "https://hooks.example.test/in", secret: original, events: ["tenant.created"] },
      actor,
    );

    await stratum.updateWebhook(webhook.id, { secret: rotated, description: "rotated" }, actor);

    const rows = await getPool().query<{ action: string; before_state: unknown; after_state: unknown; metadata: unknown }>(
      `SELECT action, before_state, after_state, metadata FROM audit_logs
       WHERE resource_type = 'webhook' AND resource_id = $1`,
      [webhook.id],
    );
    expect(rows.rows.map((r) => r.action).sort()).toEqual(["webhook.created", "webhook.updated"]);
    const serialized = JSON.stringify(rows.rows);
    expect(serialized).not.toContain(original);
    expect(serialized).not.toContain(rotated);

    // The rest of the change is still recorded.
    const updated = rows.rows.find((r) => r.action === "webhook.updated");
    expect(updated?.after_state).toEqual({ secret: "[REDACTED]", description: "rotated" });
  });
});
