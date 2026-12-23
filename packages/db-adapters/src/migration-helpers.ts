import pg from "pg";
import { assertPoliciesIsolate, assertSubtreeFunction, SUBTREE_READ_FILTER, type CreatePolicyOptions } from "./rls/manager.js";

// Validate table name to prevent SQL injection (only allows alphanumeric + underscores)
function validateTableName(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid table name: ${name}`);
  }
  return name;
}

export async function addTenantColumn(
  client: pg.PoolClient,
  tableName: string,
): Promise<void> {
  const safe = validateTableName(tableName);
  await client.query(
    `ALTER TABLE ${safe} ADD COLUMN tenant_id UUID NOT NULL`,
  );
}

export async function enableRLS(
  client: pg.PoolClient,
  tableName: string,
): Promise<void> {
  const safe = validateTableName(tableName);
  await client.query(`ALTER TABLE ${safe} ENABLE ROW LEVEL SECURITY`);
  await client.query(`ALTER TABLE ${safe} FORCE ROW LEVEL SECURITY`);
}

export async function createIsolationPolicy(
  client: pg.PoolClient,
  tableName: string,
  options: CreatePolicyOptions = {},
): Promise<void> {
  const safe = validateTableName(tableName);
  if (options.subtreeRead) {
    await assertSubtreeFunction(client);
  }
  await assertPoliciesIsolate(client, safe, options.controlRole);
  await client.query(
    `CREATE POLICY tenant_isolation ON ${safe}
     USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)`,
  );
  if (options.subtreeRead) {
    await client.query(
      `CREATE POLICY tenant_subtree_read ON ${safe} FOR SELECT USING (${SUBTREE_READ_FILTER})`,
    );
  }
}

export async function migrateTable(
  client: pg.PoolClient,
  tableName: string,
): Promise<void> {
  // Refuse a table with an open policy before changing it.
  await assertPoliciesIsolate(client, validateTableName(tableName));
  await addTenantColumn(client, tableName);
  await enableRLS(client, tableName);
  await createIsolationPolicy(client, tableName);
}
