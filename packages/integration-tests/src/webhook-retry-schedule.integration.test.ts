import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { Stratum } from "@stratum-hq/lib";
import {
  getPool,
  closePool,
  runMigrations,
  cleanTestData,
  getAdminPool,
  getAppPool,
  useControlPlaneLogins,
} from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

// A failed delivery must be retried when it is due, with no other event to
// trigger it, and a server that starts must pick up what an earlier process
// left due. Every webhook URL here is a loopback address, which the delivery
// code refuses, so each attempt fails without a network request.

process.env.JWT_SECRET = "integration-test-jwt-secret";

async function pendingDelivery(attempts: number): Promise<string> {
  const db = getPool();
  const slug = uniqueSlug("wrs");
  const tenant = await db.query<{ id: string }>(
    `INSERT INTO tenants (name, slug, ancestry_path, depth) VALUES ($1, $1, '/', 0) RETURNING id`,
    [slug],
  );
  const tenantId = tenant.rows[0].id;
  const webhook = await db.query<{ id: string }>(
    `INSERT INTO webhooks (tenant_id, url, secret_hash, events, active)
     VALUES ($1, 'http://127.0.0.1:9/hook', 'x', ARRAY['tenant.created'], true) RETURNING id`,
    [tenantId],
  );
  const event = await db.query<{ id: string }>(
    `INSERT INTO webhook_events (type, tenant_id) VALUES ('tenant.created', $1) RETURNING id`,
    [tenantId],
  );
  const delivery = await db.query<{ id: string }>(
    `INSERT INTO webhook_deliveries (webhook_id, event_id, status, attempts)
     VALUES ($1, $2, 'pending', $3) RETURNING id`,
    [webhook.rows[0].id, event.rows[0].id, attempts],
  );
  return delivery.rows[0].id;
}

async function delivery(id: string) {
  const r = await getPool().query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM webhook_deliveries WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

describe("webhook retry schedule (integration)", () => {
  beforeAll(async () => {
    await runMigrations();
  });

  afterEach(async () => {
    await cleanTestData();
  });

  afterAll(async () => {
    await closePool();
  });

  it("makes the second attempt when it is due, with no other trigger", async () => {
    const stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
    const id = await pendingDelivery(0);

    await stratum.processWebhookDeliveries();
    expect(await delivery(id)).toEqual({ status: "pending", attempts: 1 });

    // The first retry is due after 5 seconds.
    await vi.waitFor(async () => expect((await delivery(id)).attempts).toBe(2), {
      timeout: 9_000,
      interval: 250,
    });
  }, 15_000);

  it("delivers what an earlier process left due when the control plane starts listening", async () => {
    const id = await pendingDelivery(4);
    const { buildApp } = await import("../../control-plane/dist/app.js");
    const cpDb = await import("../../control-plane/dist/db/connection.js");
    const restoreLogins = useControlPlaneLogins();
    const app = await buildApp();
    app.log.level = "silent";
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
      // The fifth attempt is the last one, so the delivery reaches the DLQ.
      await vi.waitFor(async () => expect(await delivery(id)).toEqual({ status: "failed", attempts: 5 }), {
        timeout: 5_000,
        interval: 50,
      });
    } finally {
      await app.close();
      await cpDb.closePool();
      restoreLogins();
    }
  });
});
