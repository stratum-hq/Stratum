import { describe, it, expect, afterAll } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { ltree } from "@electric-sql/pglite/contrib/ltree";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { createPglitePool, createRestrictedPool } from "@stratum-hq/db-adapters/pglite";
import { Stratum } from "@stratum-hq/lib";
import { installPublished1x, publishedLib1x } from "./helpers/published-1x.js";

/**
 * The PGlite steps of the migration guide, run from the code of the guide, on a
 * data directory that the published 1.11 library made. It needs no server.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const GUIDE = path.join(ROOT, "website/src/content/docs/guides/v2-migration.mdx");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "stratum-pglite-guide-"));

afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

/** Return the code block of the guide that has the title `title`. */
function guideScript(title: string): string {
  const guide = fs.readFileSync(GUIDE, "utf8");
  const block = new RegExp(`^( *)\`\`\`js title="${title}"\\n([\\s\\S]*?)^ *\`\`\`$`, "m").exec(guide);
  if (!block) throw new Error(`The guide has no code block ${title}`);
  return block[2].replaceAll(new RegExp(`^${block[1]}`, "gm"), "");
}

/**
 * Run a script of the guide in `work`, with the Stratum packages of `stratum`,
 * a node_modules/@stratum-hq directory.
 */
async function runGuideScript(title: string, stratum: (name: string) => string): Promise<void> {
  const project = path.join(work, `project-${title}`);
  const link = (name: string, target: string): void => {
    const at = path.join(project, "node_modules", name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, "junction");
  };
  for (const name of ["pglite", "pglite-tools"]) {
    link(`@electric-sql/${name}`, path.join(ROOT, "node_modules/@electric-sql", name));
  }
  for (const name of ["lib", "db-adapters"]) link(`@stratum-hq/${name}`, stratum(name));
  const script = path.join(project, title);
  fs.writeFileSync(script, guideScript(title));
  await promisify(execFile)(process.execPath, [script], { cwd: work });
}

describe("the PGlite steps of the migration guide", () => {
  it("move a 1.x data directory to 2.0 with its rows", async () => {
    // A 1.x application: the published library, the extensions and the restricted pool.
    const lib1x = await publishedLib1x();
    const before = new PGlite({ dataDir: path.join(work, "data"), extensions: { ltree, uuid_ossp } });
    const adminPool = await createPglitePool(before);
    // The published 1.x library accepts one pool; the types here are those of this repository.
    const options1x = { pool: adminPool, autoMigrate: true } as unknown as ConstructorParameters<typeof lib1x.Stratum>[0];
    const old = new lib1x.Stratum(options1x);
    await old.initialize();
    await createRestrictedPool(adminPool);
    const root = await old.createTenant({ name: "Root", slug: "root" });
    const child = await old.createTenant({ name: "Child", slug: "child", parent_id: root.id });
    await old.setConfig(root.id, "seats", { value: 5 });
    await before.close();

    const published = await installPublished1x();
    await runGuideScript("dump-1x.mjs", (name) => path.join(published, "node_modules/@stratum-hq", name));
    await runGuideScript("migrate-2.0.mjs", (name) => path.join(ROOT, "packages", name));

    const dataDir = path.join(work, "data-2.0");
    const db = new PGlite({ dataDir, extensions: { ltree, uuid_ossp } });
    const movedPool = await createPglitePool(db);
    const stratum = new Stratum({ adminPool: movedPool, pool: await createRestrictedPool(movedPool) });
    const moved = await stratum.getTenant(child.id);
    expect(moved.ancestry_path).toBe(`/${root.id}`);
    expect(moved).not.toHaveProperty("ancestry_ltree");
    expect((await stratum.resolveConfig(child.id)).seats.value).toBe(5);

    // The last part of the guide: after the drop, PGlite needs no extension.
    await db.exec('DROP EXTENSION "ltree"; DROP EXTENSION "uuid-ossp";');
    await db.close();
    const plain = new PGlite({ dataDir });
    const { rows } = await plain.query<{ name: string }>("SELECT name FROM tenants ORDER BY depth");
    expect(rows.map((r) => r.name)).toEqual(["Root", "Child"]);
    await plain.close();
  }, 300_000);
});
