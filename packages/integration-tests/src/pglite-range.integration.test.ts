import { PGlite } from "@electric-sql/pglite";
import { createPglitePool, createRestrictedPool } from "@stratum-hq/db-adapters/pglite";
import { Stratum } from "@stratum-hq/lib";
import { expect, it } from "vitest";

/**
 * The library on the installed PGlite. The peer range workflow runs this file
 * with the lowest and the highest version of the range. It needs no server.
 */
it("migrates, writes tenants and applies row-level security on PGlite", async () => {
  const db = new PGlite();
  const adminPool = await createPglitePool(db);
  const stratum = new Stratum({ adminPool, pool: await createRestrictedPool(adminPool), autoMigrate: true });
  await stratum.initialize();

  const root = await stratum.createTenant({ name: "Root", slug: "root" });
  const child = await stratum.createTenant({ name: "Child", slug: "child", parent_id: root.id });
  await stratum.setConfig(root.id, "seats", { value: 5 });

  expect((await stratum.resolveConfig(child.id)).seats.value).toBe(5);
  const restricted = await createRestrictedPool(adminPool);
  expect((await restricted.query("SELECT * FROM config_entries")).rows).toEqual([]);
  await db.close();
}, 300_000);
