import pg from "pg";
import { rollback } from "./transaction.js";

export abstract class BaseAdapter {
  protected pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async executeWithTenantContext<T>(
    tenantId: string,
    queryFn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let releaseErr: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const result = await queryFn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      releaseErr = await rollback(client);
      throw err;
    } finally {
      if (!releaseErr) {
        try {
          await client.query("RESET app.current_tenant_id");
        } catch (err) {
          releaseErr = err instanceof Error ? err : new Error(String(err));
        }
      }
      client.release(releaseErr);
    }
  }
}
