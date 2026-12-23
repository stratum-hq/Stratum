// Type test: the documented createTenantPool and createSchemaTenantPool calls
// compile, and a tenant ID or slug as the first argument of query() does not.
// `npm run typecheck` compiles this file through tsconfig.types.json. It never runs.
// The example comes from packages/db-adapters/README.md and
// website/src/content/docs/packages/db-adapters.mdx.

import { Pool } from "pg";
import { createSchemaTenantPool, createTenantPool } from "@stratum-hq/db-adapters";

declare const pool: Pool;
declare function getTenantContext(): { tenant_id: string };

export async function documentedCall(orderId: string) {
  const tenantPool = createTenantPool(pool, () => getTenantContext().tenant_id);
  const all = await tenantPool.query("SELECT * FROM orders");
  const one = await tenantPool.query<{ id: string }>("SELECT id FROM orders WHERE id = $1", [orderId]);
  // @ts-expect-error The tenant ID comes from the context function, not from an argument.
  void tenantPool.query("tenant-id", "SELECT * FROM orders");
  await tenantPool.executeWithTenantContext("tenant-id", (client) => client.query("SELECT 1"));
  return [all.rows.length, one.rows[0].id];
}

export async function schemaPoolCall() {
  const tenantPool = createSchemaTenantPool(pool, () => "acme");
  const all = await tenantPool.query("SELECT * FROM orders");
  const one = await tenantPool.query<{ id: string }>("SELECT id FROM orders WHERE id = $1", ["1"]);
  // @ts-expect-error The slug comes from the context function, not from an argument.
  void tenantPool.query("acme", "SELECT * FROM orders");
  await tenantPool.executeWithTenantContext("acme", (client) => client.query("SELECT 1"));
  return [all.rows.length, one.rows[0].id];
}
