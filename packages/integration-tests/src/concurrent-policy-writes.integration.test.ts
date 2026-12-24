import pg from "pg";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Stratum } from "@stratum-hq/lib";
import { getPool, closePool, runMigrations, cleanTestData, getAdminPool, getAppPool } from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";
import { track, waitForLockWaiters } from "./helpers/interleave.js";

/**
 * Config and permission writes that race each other, and config of a tenant
 * that moves, in real Postgres transactions.
 */

const DATABASE_URL =
  process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";
const GATE = 919_191_920;

let stratum: Stratum;

const tenant = (parent_id?: string) =>
  stratum.createTenant({ name: "T", slug: uniqueSlug("cpw"), parent_id });

async function stored(tenantId: string, key: string) {
  const res = await getPool().query<{ value: unknown; sensitive: boolean }>(
    "SELECT value, sensitive FROM config_entries WHERE tenant_id = $1 AND key = $2",
    [tenantId, key],
  );
  return res.rows[0];
}

/** An open transaction on its own connection. */
async function begin(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query("BEGIN");
  return client;
}

beforeAll(async () => {
  process.env.STRATUM_ENCRYPTION_KEY = "test-encryption-key-32chars-long!";
  await runMigrations();
  stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
  // An insert of the value "gated" waits, inside its transaction, on GATE.
  await getPool().query(`
    CREATE OR REPLACE FUNCTION cpw_test_gate() RETURNS trigger AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE}); RETURN NEW; END;
    $$ LANGUAGE plpgsql`);
  await getPool().query(`DROP TRIGGER IF EXISTS cpw_test_gate ON config_entries`);
  await getPool().query(`
    CREATE TRIGGER cpw_test_gate BEFORE INSERT ON config_entries
      FOR EACH ROW WHEN (NEW.value = '"gated"'::jsonb) EXECUTE FUNCTION cpw_test_gate()`);
});

afterEach(cleanTestData);

afterAll(async () => {
  delete process.env.STRATUM_ENCRYPTION_KEY;
  await getPool().query(`DROP TRIGGER IF EXISTS cpw_test_gate ON config_entries`);
  await getPool().query(`DROP FUNCTION IF EXISTS cpw_test_gate()`);
  await closePool();
});

describe("a sensitive flag and a descendant's write at the same time", () => {
  for (const [label, write] of [
    ["setConfig", (id: string) => stratum.setConfig(id, "secret", { value: "gated" })],
    ["batchSetConfig", (id: string) => stratum.batchSetConfig(id, [{ key: "secret", value: "gated" }])],
  ] as const) {
    it(`stores the value of a concurrent ${label} encrypted`, async () => {
      const root = await tenant();
      const child = await tenant(root.id);
      const gate = await begin();
      await gate.query(`SELECT pg_advisory_xact_lock(${GATE})`);

      const childWrite = track<unknown>(write(child.id));
      await waitForLockWaiters(getPool(), 1, childWrite);
      const parentWrite = track(stratum.setConfig(root.id, "secret", { value: "r", sensitive: true }));
      await waitForLockWaiters(getPool(), 2, parentWrite);
      await gate.query("COMMIT");
      await gate.end();

      expect(await childWrite.result).toMatchObject({ ok: true });
      expect(await parentWrite.result).toMatchObject({ ok: true });
      const row = await stored(child.id, "secret");
      expect(row.sensitive).toBe(true);
      expect(JSON.stringify(row.value)).not.toContain("gated");
      expect((await stratum.resolveConfig(child.id)).secret).toMatchObject({ value: "gated" });
    });
  }
});

describe("moving a tenant under an ancestor with sensitive keys", () => {
  it("encrypts the matching entries of the moved subtree and records it", async () => {
    const plain = await tenant();
    const strict = await tenant();
    const moved = await tenant(plain.id);
    const below = await tenant(moved.id);
    await stratum.setConfig(strict.id, "secret", { value: "s", sensitive: true });
    await stratum.setConfig(moved.id, "secret", { value: "moved-value" });
    await stratum.setConfig(moved.id, "color", { value: "blue" });
    await stratum.setConfig(below.id, "secret", { value: "below-value" });

    await stratum.moveTenant(moved.id, strict.id, { actor_id: "op", actor_type: "api_key" });

    for (const [id, value] of [[moved.id, "moved-value"], [below.id, "below-value"]]) {
      const row = await stored(id, "secret");
      expect(row.sensitive).toBe(true);
      expect(JSON.stringify(row.value)).not.toContain(value);
      expect((await stratum.resolveConfig(id)).secret).toMatchObject({ value });
    }
    expect(await stored(moved.id, "color")).toEqual({ value: "blue", sensitive: false });
    const audit = await getPool().query(
      "SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'config.sensitive_applied'",
      [moved.id],
    );
    expect(audit.rowCount).toBe(1);
  });
});

describe("a permission that becomes PERMANENT while it is changed", () => {
  for (const [label, change] of [
    ["deletePermission", (t: string, p: string) => stratum.deletePermission(t, p)],
    ["updatePermission", (t: string, p: string) => stratum.updatePermission(t, p, { revocation_mode: "SOFT" })],
  ] as const) {
    it(`refuses the concurrent ${label}`, async () => {
      const owner = await tenant();
      const policy = await stratum.createPermission(owner.id, { key: "k", value: true, revocation_mode: "SOFT" });
      const other = await begin();
      await other.query("UPDATE permission_policies SET revocation_mode = 'PERMANENT' WHERE id = $1", [policy.id]);

      const op = track<unknown>(change(owner.id, policy.id));
      await waitForLockWaiters(getPool(), 1, op);
      await other.query("COMMIT");
      await other.end();

      expect(await op.result).toMatchObject({ ok: false });
      const row = await getPool().query("SELECT revocation_mode FROM permission_policies WHERE id = $1", [policy.id]);
      expect(row.rows).toEqual([{ revocation_mode: "PERMANENT" }]);
    });
  }
});

describe("createPermission value", () => {
  it("stores an explicit null and defaults an omitted value to true", async () => {
    const owner = await tenant();
    expect((await stratum.createPermission(owner.id, { key: "none", value: null })).value).toBeNull();
    expect((await stratum.createPermission(owner.id, { key: "omitted" })).value).toBe(true);
  });
});

describe("assignRoleToKey", () => {
  it("accepts a global role or one of the key's tenant or its ancestors, and no other", async () => {
    const root = await tenant();
    const child = await tenant(root.id);
    const sibling = await tenant(root.id);
    const key = await stratum.createApiKey(child.id, "k");
    const role = (tenant_id: string | null) =>
      stratum.createRole({ name: uniqueSlug("r"), scopes: ["read"], tenant_id });

    for (const owner of [null, root.id, child.id]) {
      expect(await stratum.assignRoleToKey(key.id, (await role(owner)).id)).toBe(true);
    }
    const grandchild = await tenant(child.id);
    for (const owner of [sibling.id, grandchild.id]) {
      await expect(stratum.assignRoleToKey(key.id, (await role(owner)).id)).rejects.toThrow(/role belongs/);
    }
  });
});

describe("region URLs", () => {
  it("refuses a control plane URL with credentials when called without the HTTP API", async () => {
    const url = "https://user:pass@region.example";
    await expect(
      stratum.createRegion({ display_name: "R", slug: "cpw_region", control_plane_url: url }),
    ).rejects.toThrow();
    const region = await stratum.createRegion({ display_name: "R", slug: "cpw_region" });
    await expect(stratum.updateRegion(region.id, { control_plane_url: url })).rejects.toThrow();
    await stratum.deleteRegion(region.id);
  });
});

describe("tenant export", () => {
  it("is recorded in the audit log when the caller passes an audit context", async () => {
    const owner = await tenant();
    await stratum.exportTenantData(owner.id, { actor_id: "op", actor_type: "api_key" });
    const res = await getPool().query("SELECT actor_id FROM audit_logs WHERE action = 'tenant.exported' AND tenant_id = $1", [owner.id]);
    expect(res.rows).toEqual([{ actor_id: "op" }]);
  });
});

describe("webhook that was switched off", () => {
  it("fails its pending deliveries without sending them", async () => {
    const owner = await tenant();
    const db = getPool();
    const hook = await db.query<{ id: string }>(
      `INSERT INTO webhooks (tenant_id, url, secret_hash, events, active)
       VALUES ($1, 'https://example.com/hook', 'x', ARRAY['tenant.created'], false) RETURNING id`, [owner.id]);
    const event = await db.query<{ id: string }>(
      `INSERT INTO webhook_events (type, tenant_id) VALUES ('tenant.created', $1) RETURNING id`, [owner.id]);
    const delivery = await db.query<{ id: string }>(
      `INSERT INTO webhook_deliveries (webhook_id, event_id, status) VALUES ($1, $2, 'pending') RETURNING id`,
      [hook.rows[0].id, event.rows[0].id]);
    await stratum.processWebhookDeliveries();
    const row = await db.query("SELECT status, last_error FROM webhook_deliveries WHERE id = $1", [delivery.rows[0].id]);
    expect(row.rows).toEqual([{ status: "failed", last_error: "Webhook is inactive" }]);
  });
});
