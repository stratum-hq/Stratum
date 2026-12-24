import pg from "pg";

// The Stratum library is the trusted CONTROL PLANE: it manages the whole tenant
// tree (authenticating keys before any tenant is known, resolving inherited
// config up the ancestry chain, listing descendants, moving subtrees, cascade
// ops). By construction it reads and writes across tenant boundaries, so its
// pool logs in as a member of the control role, whose stratum_control_plane
// policies admit every row. The helpers change no session setting: a login
// that is not a member fails closed. Row-level security stays enforced on the
// separate data-plane path (packages/db-adapters, withTenantContext); see
// docs/adr/0001-postgres-rls-defense-in-depth.md.
//
// This is the single chokepoint for all lib database access: every service goes
// through withClient / withTransaction, so no service function needs to change.

// A failed ROLLBACK must not replace the caller's error. Callers map error
// codes such as 23505, so the original error must reach them unchanged. The
// ROLLBACK error goes to client.release instead: a truthy argument makes
// pg-pool destroy the connection, so no later caller gets a connection in an
// unknown transaction state.
async function rollback(client: pg.PoolClient): Promise<Error | undefined> {
  try {
    await client.query("ROLLBACK");
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

export async function withClient<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    rollbackErr = await rollback(client);
    throw err;
  } finally {
    client.release(rollbackErr);
  }
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let rollbackErr: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    rollbackErr = await rollback(client);
    throw err;
  } finally {
    client.release(rollbackErr);
  }
}
