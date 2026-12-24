import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Stratum } from "@stratum-hq/lib";
import {
  getPool,
  closePool,
  runMigrations,
  cleanTestData,
  getAdminPool,
  getAppPool,
} from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

/**
 * ancestry_path holds ids, so a slug rename must leave the path of each
 * descendant as it is, and the subtree queries must keep matching parent_id.
 */
describe("the tree after a slug rename (integration)", () => {
  let stratum: Stratum;

  beforeAll(async () => {
    await runMigrations();
    stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
  });

  afterEach(async () => {
    await cleanTestData();
  });

  afterAll(async () => {
    await closePool();
  });

  async function pathOf(id: string): Promise<string> {
    const res = await getPool().query<{ path: string }>(`SELECT ancestry_path AS path FROM tenants WHERE id = $1`, [id]);
    return res.rows[0].path;
  }

  it("keeps every descendant's path when a tenant's slug is renamed", async () => {
    const root = await stratum.createTenant({ name: "R", slug: uniqueSlug("lr") });
    const mid = await stratum.createTenant({ name: "M", slug: uniqueSlug("lm"), parent_id: root.id });
    const child = await stratum.createTenant({ name: "C", slug: uniqueSlug("lc"), parent_id: mid.id });
    const grand = await stratum.createTenant({ name: "G", slug: uniqueSlug("lg"), parent_id: child.id });

    await stratum.updateTenant(mid.id, { slug: uniqueSlug("lmren") });

    expect(await pathOf(mid.id)).toBe(`/${root.id}`);
    expect(await pathOf(child.id)).toBe(`/${root.id}/${mid.id}`);
    expect(await pathOf(grand.id)).toBe(`/${root.id}/${mid.id}/${child.id}`);
    expect((await stratum.getDescendants(mid.id)).map((t) => t.id).sort()).toEqual([child.id, grand.id].sort());
  });

  it("keeps descendant paths consistent after a move followed by a rename", async () => {
    const a = await stratum.createTenant({ name: "A", slug: uniqueSlug("la") });
    const b = await stratum.createTenant({ name: "B", slug: uniqueSlug("lb") });
    const mid = await stratum.createTenant({ name: "M", slug: uniqueSlug("lm2"), parent_id: a.id });
    const leaf = await stratum.createTenant({ name: "L", slug: uniqueSlug("ll2"), parent_id: mid.id });

    await stratum.moveTenant(mid.id, b.id);
    await stratum.updateTenant(mid.id, { slug: uniqueSlug("lm2ren") });

    expect(await pathOf(leaf.id)).toBe(`/${b.id}/${mid.id}`);
  });
});
