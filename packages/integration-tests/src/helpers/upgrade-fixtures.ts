import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

/**
 * The stored 1.x databases that the upgrade tests start from.
 * `scripts/create-upgrade-fixtures.mjs` creates them.
 */

export const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../fixtures/upgrade");

export interface StartingPoint {
  /** The file name of the stored database, without `.sql`. */
  name: string;
  /** The `@stratum-hq/lib` release that created the schema. */
  libVersion: string;
  /** The last migration that the release applied. */
  lastMigration: string;
  /** The role that the grants of the schema name. The server must have it. */
  controlRole?: string;
  /** A migration name of an early release that `_migrations` also holds. */
  oldMigrationName?: string;
}

export const STARTING_POINTS: readonly StartingPoint[] = JSON.parse(
  fs.readFileSync(path.join(FIXTURE_DIR, "starting-points.json"), "utf8"),
) as StartingPoint[];

/**
 * Restores a stored database into the empty database at `connectionString`.
 * It creates the control role if the server does not have it. The connecting
 * role must be able to create extensions. A stored database with a control role
 * also needs a superuser, because that role owns some of its functions.
 * It throws if the file is missing or a statement fails.
 */
export async function restoreStoredDatabase(point: StartingPoint, connectionString: string): Promise<void> {
  const sql = fs.readFileSync(path.join(FIXTURE_DIR, `${point.name}.sql`), "utf8");
  // The file changes settings of its session, so the client is not reused.
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    if (point.controlRole) {
      await client.query(`DO $$ BEGIN
        CREATE ROLE "${point.controlRole}" NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;`);
    }
    await client.query(sql);
  } finally {
    await client.end();
  }
}
