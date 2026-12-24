import pg from "pg";
import { withClient } from "./pool-helpers.js";
import { assertRoleName } from "./migration-sql.js";
import { assertRoleSubjectToRls, LOCK_SQL, logExtensionsUnused, migrateSchema } from "./migrate.js";
import { schemaOfTable } from "./pinned-query.js";
import { readsEveryRow } from "./readiness.js";

export interface MigrateSchemasOptions {
  pool: pg.Pool;
  concurrency?: number;
  onProgress?: (schema: string, index: number, total: number) => void;
  enforceRls?: boolean;
  /** The control role; see MigrateOptions.controlRole. */
  controlRole?: string;
  /** Lets migrateAllSchemas grant the control role to the login of `pool`; see MigrateOptions.applyControlRole. */
  applyControlRole?: boolean;
}

export interface MigrateSchemasResult {
  succeeded: string[];
  failed: { schema: string; error: Error }[];
}

/**
 * Discover all tenant schemas (tenants with SCHEMA_PER_TENANT isolation)
 * and migrate each one as migrate() does, each in its own transaction.
 *
 * Continues on error: schemas that fail are collected in result.failed[].
 */
export async function migrateAllSchemas(
  options: MigrateSchemasOptions,
): Promise<MigrateSchemasResult> {
  const { pool, concurrency = 5, onProgress, enforceRls, controlRole, applyControlRole } = options;
  if (controlRole !== undefined) assertRoleName(controlRole, "control role");

  if (enforceRls) {
    await assertRoleSubjectToRls(pool);
  }

  // Without the control role the discovery query returns no tenant, and the
  // run would report success without a migration.
  await assertReadsEveryTenant(pool);
  const { rows } = await withClient(pool, (client) =>
    client.query<{ slug: string }>(
      `SELECT slug FROM tenants WHERE isolation_strategy = 'SCHEMA_PER_TENANT' AND (deleted_at IS NULL) ORDER BY slug`,
    ),
  );

  const schemas = rows.map((r) => `tenant_${r.slug}`);
  const result: MigrateSchemasResult = { succeeded: [], failed: [] };

  if (schemas.length === 0) {
    return result;
  }

  // Process schemas in chunks of `concurrency` size
  let completed = 0;
  for (let i = 0; i < schemas.length; i += concurrency) {
    const chunk = schemas.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      chunk.map((schema) => migrateTenantSchema(pool, schema, { controlRole, applyControlRole })),
    );

    for (let j = 0; j < results.length; j++) {
      const schema = chunk[j];
      const outcome = results[j];
      if (outcome.status === "fulfilled") {
        result.succeeded.push(schema);
      } else {
        const err = outcome.reason;
        result.failed.push({
          schema,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
      completed++;
      onProgress?.(schema, completed, schemas.length);
    }
  }

  return result;
}

/** Throws when row-level security hides rows of the tenants table from the login of `pool`. */
async function assertReadsEveryTenant(pool: pg.Pool): Promise<void> {
  const schema = await schemaOfTable(pool);
  if (schema === null) return;
  const every = await withClient(pool, (client) => readsEveryRow(client, schema, "tenants"));
  if (!every) {
    throw new Error(
      "[stratum] migrateAllSchemas: the login of pool cannot read every tenant. " +
        "Run it on the admin login, a member of the control role.",
    );
  }
}

async function migrateTenantSchema(
  pool: pg.Pool,
  schema: string,
  options: Pick<MigrateSchemasOptions, "controlRole" | "applyControlRole">,
): Promise<void> {
  // Use a hash of the schema name for a unique advisory lock key per schema
  const lockKey = hashSchemaLock(schema);
  // Refuses a name that is not a plain identifier.
  quoteIdent(schema);

  const client = await pool.connect();
  let upgraded = false;
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)`, [lockKey]);
    await client.query(LOCK_SQL);
    upgraded = await migrateSchema(client, schema, options);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  } finally {
    client.release();
  }
  if (upgraded) logExtensionsUnused(schema);
}

/**
 * Produce a stable int32 advisory lock key from a schema name.
 * Uses a simple djb2-style hash.
 */
function hashSchemaLock(schema: string): number {
  let hash = 5381;
  for (let i = 0; i < schema.length; i++) {
    hash = ((hash << 5) + hash + schema.charCodeAt(i)) | 0;
  }
  // Offset from the base migrate lock (8675309) to avoid collision
  return (hash ^ 0x5354524d) | 0; // XOR with "STRM"
}

function quoteIdent(name: string): string {
  // Simple identifier quoting: disallow anything that could break out
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Invalid schema name: ${name}`);
  }
  // PostgreSQL truncates longer identifiers, which could name another schema.
  if (Buffer.byteLength(name) > 63) {
    throw new Error(`Schema name exceeds 63 bytes: ${name}`);
  }
  return `"${name}"`;
}
