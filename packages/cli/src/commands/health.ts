import type pg from "pg";
import { meetsServerVersion } from "@stratum-hq/lib";
import {
  connectDb,
  connectAdminDb,
  findStratumSchema,
  loginSchemaWarning,
  controlRoleFlag,
  has1xSchema,
  checkedSchemas,
  SCHEMA_1X_MESSAGE,
  checkBypassRLS,
  checkStratumTables,
  scanTables,
} from "../utils/db.js";
import { setupChecks } from "./doctor.js";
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
    if (meetsServerVersion(major * 10000)) {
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

    // The checks below read the 2.x schema.
    if (await has1xSchema(pool)) {
      log.fail(SCHEMA_1X_MESSAGE);
      process.exit(1);
    }

    // 4. Stratum tables
    const stratumSchema = await findStratumSchema(pool, flags, adminPool);
    const schemaWarning = adminPool ? await loginSchemaWarning(pool, adminPool) : null;
    if (schemaWarning) log.warn(schemaWarning);
    const schema = stratumSchema ?? "public";
    const schemas = await checkedSchemas(pool, schema);
    log.info(`Checked schemas: ${schemas.join(", ")}`);
    if (await checkStratumTables(pool, schema)) {
      log.success("Stratum schema tables found (tenants, config_entries, permission_policies, api_keys)");

      // 4b. The checks that doctor also runs
      log.heading("Isolation and Role Model");
      const results = await setupChecks({ pool, adminPool, flags, controlRole, stratumSchema, schemas });
      for (const check of results) {
        const line = `${check.label}: ${check.summary}`;
        if (check.status === "pass") log.success(line);
        else if (check.status === "warn") log.warn(line);
        else fail(line);
        check.details?.forEach((d) => log.dim(`  ${d}`));
      }
      if (!adminPool) {
        log.warn("No admin login: set DATABASE_ADMIN_URL or pass --admin-database-url to check it too");
      }
    } else {
      log.warn("Stratum schema not found. Run the control plane to auto-migrate, or call migrate() of @stratum-hq/lib");
    }

    // 5. User tables RLS scan
    const tables = await scanTables(pool, controlRole, undefined, schema, schemas);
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
      log.info("No user tables found in the checked schemas");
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
