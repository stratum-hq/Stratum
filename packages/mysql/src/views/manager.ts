import { warnDeprecated } from "@stratum-hq/core";
import type { MysqlPoolLike, MysqlConnectionLike } from "../types.js";
import { escapeIdentifier } from "../utils.js";

/**
 * @deprecated Not supported on MySQL, and always throws.
 *
 * MySQL rejects a view whose SELECT reads a user variable
 * (ER_VIEW_SELECT_VARIABLE), so a view filtered on `@stratum_tenant_id` cannot
 * be created. Use the shared-table adapter's scoped methods instead.
 */
export async function createTenantView(
  _pool: MysqlPoolLike,
  _tableName: string,
  _viewName?: string,
): Promise<void> {
  throw new Error(
    "createTenantView is not supported: MySQL does not allow a view to read the " +
      "@stratum_tenant_id session variable. Use MysqlSharedAdapter's scoped methods instead.",
  );
}

/**
 * Drops a tenant view if it exists.
 *
 * @deprecated Removed in 2.0. Use the scoped methods of `MysqlSharedAdapter`.
 */
export async function dropTenantView(
  pool: MysqlPoolLike,
  viewName: string,
): Promise<void> {
  warnDeprecated(
    "STRATUM_MYSQL_DROP_TENANT_VIEW",
    "dropTenantView is deprecated and will be removed in 2.0. Use the scoped methods of " +
      "MysqlSharedAdapter, and remove an old view with DROP VIEW.",
  );
  const escapedView = escapeIdentifier(viewName);
  await pool.query(`DROP VIEW IF EXISTS ${escapedView}`);
}

/**
 * Sets the session variable used by tenant views.
 * Pass null to clear the variable after a request completes.
 *
 * @deprecated Removed in 2.0. Use the scoped methods of `MysqlSharedAdapter`.
 */
export async function setTenantSession(
  connection: MysqlConnectionLike,
  tenantId: string | null,
): Promise<void> {
  warnDeprecated(
    "STRATUM_MYSQL_SET_TENANT_SESSION",
    "setTenantSession is deprecated and will be removed in 2.0. Use the scoped methods of MysqlSharedAdapter.",
  );
  if (tenantId === null) {
    await connection.execute(`SET @stratum_tenant_id = NULL`);
  } else {
    await connection.execute(`SET @stratum_tenant_id = ?`, [tenantId]);
  }
}
