import type pg from "pg";

/** The default name of the NOLOGIN control role. */
export const STRATUM_CONTROL_ROLE = "stratum_control";

/** A role name Stratum accepts: a plain lowercase identifier. */
export const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Throws when `role` is not a plain lowercase identifier. */
export function assertRoleName(role: string, what: string): void {
  if (!ROLE_NAME.test(role)) {
    throw new Error(`[stratum] Invalid ${what} '${role}': use lowercase letters, digits and underscores`);
  }
}

/**
 * Sets stratum.control_role for the current transaction, which baseline.sql
 * reads. Without a name the setting stays as the session has it.
 */
export async function setControlRole(client: pg.ClientBase, controlRole: string | undefined): Promise<void> {
  if (controlRole === undefined) return;
  await client.query("SELECT pg_catalog.set_config('stratum.control_role', $1, true)", [controlRole]);
}

/**
 * Sets stratum.apply_control_role = 'on' for the current transaction when
 * `apply` is true. baseline.sql grants the control role to the migrating
 * login only with this opt-in (or when the login is a superuser or already a
 * member), because that login must be the library's admin login and never
 * the application's.
 */
export async function setApplyControlRole(client: pg.ClientBase, apply: boolean | undefined): Promise<void> {
  if (!apply) return;
  await client.query("SELECT pg_catalog.set_config('stratum.apply_control_role', 'on', true)");
}
