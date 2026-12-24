import type pg from "pg";
import { inspectRoleModel } from "@stratum-hq/lib";
import {
  connectDb,
  connectAdminDb,
  findStratumSchema,
  getAdminConnectionString,
  getConnectionString,
  loginSchemaWarning,
  onStratumSchema,
  controlRoleFlag,
  checkBypassRLS,
  checkStratumTables,
  scanTables,
} from "../utils/db.js";
import { roleModelChecks } from "../utils/role-model.js";
import * as log from "../utils/log.js";

/**
 * Checks the database setup. Exits 1 when a check fails, like `doctor`;
 * warnings keep exit code 0.
 */
export async function health(flags: Record<string, string | boolean>): Promise<void> {
  log.heading("Stratum Health Check");
  const controlRole = controlRoleFlag(flags);
  let failures = 0;
  const fail = (msg: string): void => {
    failures += 1;
    log.fail(msg);
  };

  // 1. Database connection
  let pool;
  try {
    pool = await connectDb(flags);
    log.success("Database connection OK");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.fail(`Database connection failed: ${msg}`);
    log.info('Set DATABASE_URL or use --database-url <url>');
    process.exit(1);
  }

  let adminPool: pg.Pool | undefined;
  try {
    adminPool = await connectAdminDb(flags);
    if (adminPool) log.success("Admin database connection OK");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(msg);
  }

  try {
    // 2. PostgreSQL version
    const versionResult = await pool.query("SHOW server_version;");
    const version = versionResult.rows[0].server_version;
    const major = parseInt(version.split(".")[0], 10);
    if (major >= 16) {
      log.success(`PostgreSQL ${version}`);
    } else {
      fail(`PostgreSQL ${version} (16+ required)`);
    }

    // 3. BYPASSRLS check
    const hasBypass = await checkBypassRLS(pool);
    if (hasBypass) {
      fail("Current role has BYPASSRLS; this bypasses all RLS policies!");
      log.info("Fix: ALTER ROLE <your_role> NOBYPASSRLS;");
    } else {
      log.success("Current role does NOT have BYPASSRLS");
    }

    // 4. Stratum tables
    const stratumSchema = await findStratumSchema(pool, flags, adminPool);
    const schemaWarning = adminPool ? await loginSchemaWarning(pool, adminPool) : null;
    if (schemaWarning) log.warn(schemaWarning);
    const hasStratumTables = await checkStratumTables(pool, stratumSchema ?? "public");
    if (hasStratumTables) {
      log.success("Stratum schema tables found (tenants, config_entries, permission_policies, api_keys)");

      // 4b. Role model
      log.heading("Role Model");
      let appOnSchema = pool;
      let adminOnSchema = adminPool;
      try {
        appOnSchema = await onStratumSchema(pool, getConnectionString(flags), stratumSchema);
        if (adminPool) {
          adminOnSchema = await onStratumSchema(adminPool, getAdminConnectionString(flags) as string, stratumSchema);
        }
        const report = await inspectRoleModel({ appPool: appOnSchema, adminPool: adminOnSchema, controlRole });
        for (const check of roleModelChecks(report)) {
          const line = `${check.label}: ${check.summary}`;
          if (check.status === "pass") log.success(line);
          else if (check.status === "warn") log.warn(line);
          else fail(line);
          check.details?.forEach((d) => log.dim(`  ${d}`));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`Could not check the role model: ${msg}`);
      } finally {
        if (appOnSchema !== pool) await appOnSchema.end();
        if (adminOnSchema !== adminPool) await adminOnSchema?.end();
      }
    } else {
      log.warn("Stratum schema not found. Run the control plane to auto-migrate, or call migrate() of @stratum-hq/lib");
    }

    // 5. User tables RLS scan
    const tables = await scanTables(pool, controlRole, undefined, stratumSchema ?? "public");
    if (tables.length > 0) {
      log.heading("Table RLS Status");
      const header = ["Table", "tenant_id", "RLS", "FORCE", "Policy"];
      const rows = tables.map((t) => [
        t.table_name,
        t.has_tenant_id ? "yes" : "no",
        t.rls_enabled ? "yes" : "no",
        t.rls_forced ? "yes" : "no",
        t.has_policy ? "yes" : t.policy_issue ? "no filter" : "no",
      ]);
      log.table([header, ...rows]);

      const withPolicyIssue = tables.filter((t) => t.policy_issue);
      if (withPolicyIssue.length > 0) {
        console.log();
        log.warn(`${withPolicyIssue.length} table(s) have policies that do not isolate tenants:`);
        withPolicyIssue.forEach((t) => log.dim(`  ${t.table_name}: ${t.policy_issue}`));
      }

      const unmigrated = tables.filter((t) => !t.has_tenant_id || !t.rls_enabled || !t.rls_forced || !t.has_policy);
      if (unmigrated.length > 0) {
        console.log();
        log.info(`${unmigrated.length} table(s) need migration. Run: stratum migrate <table>`);
      }
    } else {
      log.info("No user tables found in public schema");
    }

    console.log();
  } finally {
    await pool.end();
    await adminPool?.end();
  }

  if (failures > 0) {
    log.fail(`${failures} check(s) failed`);
    console.log();
    process.exit(1);
  }
}
