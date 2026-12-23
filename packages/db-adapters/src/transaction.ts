import pg from "pg";

/**
 * Rolls back, and returns the error when that fails. Pass the result to
 * client.release: a truthy argument makes pg-pool destroy the connection.
 * After a failed ROLLBACK (a client-side query timeout is enough) the
 * connection can still be inside the caller's transaction, so the next caller
 * would run with this tenant's settings and commit this tenant's writes.
 */
export async function rollback(client: pg.PoolClient): Promise<Error | undefined> {
  try {
    await client.query("ROLLBACK");
    return undefined;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}
