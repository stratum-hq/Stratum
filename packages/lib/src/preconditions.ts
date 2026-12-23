import type pg from "pg";
import { MIGRATIONS_1X } from "./migration-names.js";
import { quoteIdentifier } from "./pinned-query.js";

/** The start of the message of each refusal of the 2.0 migration. */
export const REFUSED_20 = "[stratum] The 2.0 migration changed nothing:";

/**
 * Check that a 1.x schema can take the 2.0 migration. migrate() calls it in
 * the transaction of the migration, before its first write.
 *
 * The SQL of the migration also refuses a schema without the control role, and
 * a login that is not a member of it.
 *
 * @param client - The client of the open transaction.
 * @param schema - The schema that has the table tenants, without quotes.
 * @throws When `_migrations` is missing, or lacks a 1.x migration name.
 */
export async function assertPreconditions20(client: pg.ClientBase, schema: string): Promise<void> {
  const table = `${quoteIdentifier(schema)}._migrations`;
  const exists = await client.query<{ found: boolean }>("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found", [table]);
  if (!exists.rows[0]?.found) {
    throw new Error(`${REFUSED_20} The table tenants exists, but Stratum did not create it (schema "${schema}").`);
  }
  const { rows } = await client.query<{ name: string }>(`SELECT name FROM ${table}`);
  const recorded = new Set(rows.map((r) => r.name));
  const missing = MIGRATIONS_1X.filter((name) => !recorded.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${REFUSED_20} schema "${schema}" does not have the 1.x migrations ${missing.join(", ")}. ` +
        "Upgrade to the last 1.11 release of @stratum-hq/lib and migrate, then upgrade to 2.0.",
    );
  }
}
