import pg from "pg";
import { Stratum } from "@stratum-hq/lib";

const databaseUrl = process.env.DATABASE_URL;
const adminDatabaseUrl = process.env.DATABASE_ADMIN_URL;
if (!databaseUrl || !adminDatabaseUrl) {
  throw new Error("DATABASE_URL and DATABASE_ADMIN_URL are required.");
}

// The application login: row-level security applies to it.
export const pool = new pg.Pool({ connectionString: databaseUrl });

// The admin login: only Stratum uses it.
const adminPool = new pg.Pool({ connectionString: adminDatabaseUrl });

export const stratum = new Stratum({ pool, adminPool, autoMigrate: true, enforceRls: true });
