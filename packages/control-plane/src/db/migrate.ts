import { migrate as runMigrations } from "@stratum-hq/lib";
import type pg from "pg";
import { getAdminPool, getPool } from "./connection.js";

async function currentLogin(pool: pg.Pool): Promise<string> {
  const res = await pool.query<{ me: string }>("SELECT current_user::text AS me");
  return res.rows[0].me;
}

async function migrate(): Promise<void> {
  const adminPool = getAdminPool();
  console.log("Running migrations...");
  // The control role of lib migration 032 (see config.controlRole). Unset:
  // the database's, else stratum_control.
  const controlRole = process.env.STRATUM_CONTROL_ROLE ? { controlRole: process.env.STRATUM_CONTROL_ROLE } : {};
  // Migration 032 grants the control role to the admin login, so it must not
  // be the application's login.
  const admin = await currentLogin(adminPool);
  if (admin === (await currentLogin(getPool()))) {
    throw new Error(
      `DATABASE_ADMIN_URL and DATABASE_URL log in as the same role "${admin}". DATABASE_ADMIN_URL must be a ` +
        "separate login: the migrations make it a member of the control role, which passes every Stratum policy.",
    );
  }
  // The admin login owns the Stratum objects and may have BYPASSRLS. The RLS
  // check is about the application login, which buildApp() checks.
  await runMigrations({ pool: adminPool, applyControlRole: true, ...controlRole });
  console.log("Migrations complete.");
}

export { migrate };
