/**
 * stratum scan: migration scanner.
 *
 * Scans an existing database, identifies tables that need tenant isolation,
 * and generates migration SQL to add tenant_id columns + RLS policies.
 *
 * Usage:
 *   stratum scan                           # scan and show report
 *   stratum scan --generate                # generate migration SQL (stdout: SQL only, stderr: report)
 *   stratum scan --database-url <url>      # custom database URL
 *   stratum scan --exclude users,sessions  # exclude specific tables
 */

import { pinnedQuery } from "@stratum-hq/lib";
import {
  connectDb,
  findStratumSchema,
  controlRoleFlag,
  quoteIdent,
  scanTables,
  has1xSchema,
  checkedSchemas,
  SCHEMA_1X_MESSAGE,
  type TableInfo,
} from "../utils/db.js";
import * as log from "../utils/log.js";

interface ScanResult {
  needsTenantId: TableInfo[];
  needsRLS: TableInfo[];
  needsPolicy: TableInfo[];
  /** Tables whose existing policies do not filter by tenant. */
  badPolicy: TableInfo[];
  needsForce: TableInfo[];
  alreadyIsolated: TableInfo[];
  skipped: string[];
}

function analyzeTables(tables: TableInfo[], exclude: string[]): ScanResult {
  const result: ScanResult = {
    needsTenantId: [],
    needsRLS: [],
    needsPolicy: [],
    badPolicy: [],
    needsForce: [],
    alreadyIsolated: [],
    skipped: [],
  };

  for (const table of tables) {
    if (exclude.includes(table.table_name)) {
      result.skipped.push(table.table_name);
      continue;
    }

    if (!table.has_tenant_id) {
      result.needsTenantId.push(table);
    } else if (!table.rls_enabled) {
      result.needsRLS.push(table);
    } else if (table.policy_issue) {
      result.badPolicy.push(table);
    } else if (!table.has_policy) {
      result.needsPolicy.push(table);
    } else if (!table.rls_forced) {
      // Without FORCE the table owner bypasses every policy.
      result.needsForce.push(table);
    } else {
      result.alreadyIsolated.push(table);
    }
  }

  return result;
}

/** Every table the scan found work for. */
function tablesNeedingWork(result: ScanResult): TableInfo[] {
  return [
    ...result.needsTenantId,
    ...result.needsRLS,
    ...result.needsPolicy,
    ...result.badPolicy,
    ...result.needsForce,
  ];
}

/** The table as SQL names it: with its schema outside public. */
function sqlName(table: TableInfo): string {
  const name = quoteIdent(table.relname);
  return table.schema_name === "public" ? name : `${quoteIdent(table.schema_name)}.${name}`;
}

function generateMigrationSQL(result: ScanResult, hasTenantsTable: boolean, stratumSchema: string): string {
  const lines: string[] = [
    "-- Stratum Migration Scanner (auto-generated)",
    "-- Review carefully before running in production",
    "",
    "BEGIN;",
    "",
  ];

  // Step 1: Add tenant_id columns
  if (result.needsTenantId.length > 0) {
    lines.push("-- Step 1: Add tenant_id column to tables that need it");
    if (!hasTenantsTable) {
      lines.push(`-- No ${stratumSchema}.tenants table was found, so tenant_id gets no foreign key.`);
    }
    const tenants = stratumSchema === "public" ? "tenants" : `${quoteIdent(stratumSchema)}.tenants`;
    const reference = hasTenantsTable ? ` REFERENCES ${tenants}(id)` : "";
    for (const table of result.needsTenantId) {
      lines.push(`ALTER TABLE ${sqlName(table)} ADD COLUMN tenant_id UUID${reference};`);
    }
    lines.push("");
  }

  // Step 2: Enable RLS
  const tablesNeedingRLS = [...result.needsTenantId, ...result.needsRLS];
  if (tablesNeedingRLS.length > 0) {
    lines.push("-- Step 2: Enable Row-Level Security");
    for (const table of tablesNeedingRLS) {
      lines.push(`ALTER TABLE ${sqlName(table)} ENABLE ROW LEVEL SECURITY;`);
    }
    lines.push("");
  }

  // Step 2b: Force RLS, so the table owner is subject to the policies too
  const tablesNeedingForce = tablesNeedingWork(result).filter((t) => !t.rls_forced);
  if (tablesNeedingForce.length > 0) {
    lines.push("-- Step 2b: Force Row-Level Security (applies policies to the table owner)");
    for (const table of tablesNeedingForce) {
      lines.push(`ALTER TABLE ${sqlName(table)} FORCE ROW LEVEL SECURITY;`);
    }
    lines.push("");
  }

  // Step 3: Create RLS policies. CREATE POLICY fails when the policy exists,
  // and that error rolls back the whole script, so skip tables that have one.
  // A table whose existing policies do not filter by tenant is skipped too:
  // PostgreSQL ORs permissive policies, so adding one would not isolate it.
  const tablesNeedingPolicy = [...result.needsTenantId, ...result.needsRLS, ...result.needsPolicy]
    .filter((t) => !t.has_policy && !t.policy_issue);
  if (tablesNeedingPolicy.length > 0) {
    lines.push("-- Step 3: Create tenant isolation policies");
    for (const table of tablesNeedingPolicy) {
      lines.push(
        `CREATE POLICY tenant_isolation ON ${sqlName(table)}` +
        `  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);`,
      );
    }
    lines.push("");
  }

  // Step 4: Create indexes
  if (result.needsTenantId.length > 0) {
    lines.push("-- Step 4: Add indexes for tenant_id lookups");
    for (const table of result.needsTenantId) {
      lines.push(
        `CREATE INDEX ${quoteIdent(`idx_${table.relname}_tenant`)} ON ${sqlName(table)}(tenant_id);`,
      );
    }
    lines.push("");
  }

  const tablesWithPolicyIssue = tablesNeedingWork(result).filter((t) => t.policy_issue);
  if (tablesWithPolicyIssue.length > 0) {
    lines.push("-- Not handled here: these tables have policies that do not filter by tenant.");
    lines.push("-- Correct or drop those policies by hand, then run stratum scan again.");
    for (const table of tablesWithPolicyIssue) {
      lines.push(`--   ${table.table_name.replace(/\s+/g, " ")}: ${table.policy_issue}`);
    }
    lines.push("");
  }

  lines.push("COMMIT;");
  lines.push("");
  lines.push("-- WARNING: Tables with new tenant_id columns will have NULL values.");
  lines.push("-- You must backfill tenant_id for existing rows before enforcing NOT NULL:");
  lines.push("--   UPDATE <table> SET tenant_id = '<your-tenant-uuid>' WHERE tenant_id IS NULL;");
  lines.push("--   ALTER TABLE <table> ALTER COLUMN tenant_id SET NOT NULL;");

  return lines.join("\n");
}

export async function scan(
  _args: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const generate = flags.generate === true || flags.g === true;
  const excludeRaw = (flags.exclude as string) || "";
  const exclude = excludeRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const controlRole = controlRoleFlag(flags);

  // With --generate, stdout carries only the SQL, so that
  // `stratum scan --generate > migration.sql` writes a runnable file.
  log.setStream(generate ? "stderr" : "stdout");

  log.info("Scanning database for tables needing tenant isolation...\n");

  const pool = await connectDb(flags);

  try {
    if (await has1xSchema(pool)) {
      log.fail(SCHEMA_1X_MESSAGE);
      process.exit(1);
    }
    const stratumSchema = (await findStratumSchema(pool, flags)) ?? "public";
    const schemas = await checkedSchemas(pool, stratumSchema);
    const tables = await scanTables(pool, controlRole, undefined, stratumSchema, schemas);
    const result = analyzeTables(tables, exclude);

    const totalTables = tables.length - result.skipped.length;
    const isolated = result.alreadyIsolated.length;
    const actionNeeded =
      result.needsTenantId.length +
      result.needsRLS.length +
      result.needsPolicy.length +
      result.badPolicy.length +
      result.needsForce.length;

    // Report
    log.info(`Found ${totalTables} tables. Checked schemas: ${schemas.join(", ")}.\n`);

    if (result.alreadyIsolated.length > 0) {
      log.success(`  ${isolated} already isolated:`);
      for (const t of result.alreadyIsolated) {
        log.dim(`    ✓ ${t.table_name}`);
      }
      log.blank();
    }

    if (result.needsTenantId.length > 0) {
      log.warn(`  ${result.needsTenantId.length} need tenant_id column:`);
      for (const t of result.needsTenantId) {
        log.dim(`    ✗ ${t.table_name}: no tenant_id column`);
      }
      log.blank();
    }

    if (result.needsRLS.length > 0) {
      log.warn(`  ${result.needsRLS.length} have tenant_id but no RLS:`);
      for (const t of result.needsRLS) {
        log.dim(`    ⚠ ${t.table_name}: has tenant_id, RLS not enabled`);
      }
      log.blank();
    }

    if (result.needsPolicy.length > 0) {
      log.warn(`  ${result.needsPolicy.length} have RLS enabled but no policy:`);
      for (const t of result.needsPolicy) {
        log.dim(`    ⚠ ${t.table_name}: RLS enabled, no tenant_isolation policy`);
      }
      log.blank();
    }

    if (result.badPolicy.length > 0) {
      log.warn(`  ${result.badPolicy.length} have policies that do not isolate tenants:`);
      for (const t of result.badPolicy) {
        log.dim(`    ⚠ ${t.table_name}: ${t.policy_issue}`);
      }
      log.blank();
    }

    if (result.needsForce.length > 0) {
      log.warn(`  ${result.needsForce.length} have RLS enabled but not forced:`);
      for (const t of result.needsForce) {
        log.dim(`    ⚠ ${t.table_name}: RLS enabled, not forced (the table owner bypasses it)`);
      }
      log.blank();
    }

    if (result.skipped.length > 0) {
      log.dim(`  Skipped (excluded): ${result.skipped.join(", ")}`);
      log.blank();
    }

    if (actionNeeded === 0) {
      log.success("All tables are properly isolated. Nothing to do.\n");
      return;
    }

    // Summary
    log.info(`  Summary: ${actionNeeded} table(s) need migration, ${isolated} already done.\n`);

    if (generate) {
      const tenants = await pinnedQuery<{ ok: boolean }>(
        pool,
        "SELECT to_regclass($1) IS NOT NULL AS ok",
        [`${quoteIdent(stratumSchema)}.tenants`],
      );
      console.log(generateMigrationSQL(result, tenants.rows[0]?.ok === true, stratumSchema));
    } else {
      log.info('  Run with --generate to output migration SQL.\n');
      log.dim('  Example: stratum scan --generate > migration.sql\n');
    }
  } finally {
    await pool.end();
  }
}
