/**
 * Stratum quick start: a tenant hierarchy and config inheritance.
 *
 * compose.yaml in this directory starts PostgreSQL with the two logins.
 * See README.md.
 */
import { Pool } from "pg";
import { Stratum } from "@stratum-hq/lib";

async function main() {
  // The admin login: only Stratum uses it.
  const adminPool = new Pool({ connectionString: process.env.DATABASE_ADMIN_URL });
  // The application login: your queries use it, under row-level security.
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });

  // autoMigrate creates the Stratum tables on the first run.
  const stratum = new Stratum({ adminPool, pool, autoMigrate: true });
  await stratum.initialize();

  // Create a parent tenant and a child tenant. A second run finds both.
  const msp = await stratum.getTenantBySlug("northstar").catch(() =>
    stratum.createTenant({ name: "NorthStar MSP", slug: "northstar" }),
  );
  const client = await stratum.getTenantBySlug("client_alpha").catch(() =>
    stratum.createTenant({
      name: "Client Alpha",
      slug: "client_alpha",
      parent_id: msp.id,
    }),
  );

  // Set a value on the parent. The child inherits it.
  await stratum.setConfig(msp.id, "max_seats", { value: 500 });
  const config = await stratum.resolveConfig(client.id);
  console.log(config.max_seats.value); // 500

  await Promise.all([pool.end(), adminPool.end()]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
