import type {
  MysqlAdapter,
  MysqlSharedAdapterOptions,
  MysqlPoolLike,
  PurgeResult,
  AdapterStats,
} from "../types.js";
import { assertTenantId, escapeIdentifier, aggregatePurgeResults } from "../utils.js";

/**
 * Refuse an object or array where one value belongs. mysql2 expands them into
 * SQL (`{ id: 1 }` becomes `id` = 1, an array becomes a list), so request data
 * passed on unchecked could widen a condition. Serialize JSON column values
 * with JSON.stringify. A Date, binary data and the result of mysql2's raw()
 * are single values.
 */
function assertScalar(column: string, value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (value instanceof Date || value instanceof Uint8Array) return;
  if (typeof (value as { toSqlString?: unknown }).toSqlString === "function") return;
  throw new TypeError(
    `Value for column "${column}" must be a single value, not an object or array. ` +
      "Serialize JSON values with JSON.stringify first.",
  );
}

function assertScalars(...records: (Record<string, unknown> | undefined)[]): void {
  for (const record of records) {
    for (const [col, val] of Object.entries(record ?? {})) assertScalar(col, val);
  }
}

/**
 * Shared-table adapter: all tenants share the same tables, isolated by a
 * `tenant_id` column injected into every query via structured methods.
 */
export class MysqlSharedAdapter implements MysqlAdapter {
  private readonly pool: MysqlPoolLike;
  private readonly databaseName: string;

  constructor(options: MysqlSharedAdapterOptions) {
    this.pool = options.pool;
    this.databaseName = options.databaseName;
  }

  /**
   * SELECT with WHERE tenant_id = ?. conditions is a Record turned into AND clauses.
   * columns defaults to *.
   */
  async scopedSelect(
    tenantId: string,
    table: string,
    conditions?: Record<string, unknown>,
    columns: string[] = ["*"],
  ): Promise<unknown[]> {
    assertTenantId(tenantId);
    assertScalars(conditions);

    const cols = columns.map((c) => (c === "*" ? "*" : escapeIdentifier(c))).join(", ");
    const qualifiedTable = `${escapeIdentifier(this.databaseName)}.${escapeIdentifier(table)}`;

    const whereClauses: string[] = [`tenant_id = ?`];
    const values: unknown[] = [tenantId];

    if (conditions) {
      for (const [col, val] of Object.entries(conditions)) {
        whereClauses.push(`${escapeIdentifier(col)} = ?`);
        values.push(val);
      }
    }

    const sql = `SELECT ${cols} FROM ${qualifiedTable} WHERE ${whereClauses.join(" AND ")}`;
    const [rows] = await this.pool.query(sql, values) as [unknown[], unknown];
    return rows;
  }

  /** INSERT with tenant_id added to data. */
  async scopedInsert(
    tenantId: string,
    table: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    assertTenantId(tenantId);
    assertScalars(data);

    const row = { ...data, tenant_id: tenantId };
    const qualifiedTable = `${escapeIdentifier(this.databaseName)}.${escapeIdentifier(table)}`;
    const cols = Object.keys(row).map(escapeIdentifier).join(", ");
    const placeholders = Object.keys(row).map(() => "?").join(", ");
    const values = Object.values(row);

    const sql = `INSERT INTO ${qualifiedTable} (${cols}) VALUES (${placeholders})`;
    return this.pool.query(sql, values);
  }

  /**
   * UPDATE SET ... WHERE tenant_id = ? AND conditions.
   * tenant_id (in any letter case) is dropped from data, so an update can never
   * move a row to another tenant.
   */
  async scopedUpdate(
    tenantId: string,
    table: string,
    data: Record<string, unknown>,
    conditions: Record<string, unknown>,
  ): Promise<unknown> {
    assertTenantId(tenantId);
    assertScalars(data, conditions);

    data = Object.fromEntries(
      Object.entries(data).filter(([col]) => col.toLowerCase() !== "tenant_id"),
    );
    if (Object.keys(data).length === 0) {
      throw new Error("scopedUpdate: data has no columns to update other than tenant_id");
    }

    const qualifiedTable = `${escapeIdentifier(this.databaseName)}.${escapeIdentifier(table)}`;
    const setClauses = Object.keys(data)
      .map((col) => `${escapeIdentifier(col)} = ?`)
      .join(", ");
    const setValues = Object.values(data);

    const whereClauses: string[] = [`tenant_id = ?`];
    const whereValues: unknown[] = [tenantId];

    for (const [col, val] of Object.entries(conditions)) {
      whereClauses.push(`${escapeIdentifier(col)} = ?`);
      whereValues.push(val);
    }

    const sql = `UPDATE ${qualifiedTable} SET ${setClauses} WHERE ${whereClauses.join(" AND ")}`;
    return this.pool.query(sql, [...setValues, ...whereValues]);
  }

  /** DELETE WHERE tenant_id = ? AND optional conditions. */
  async scopedDelete(
    tenantId: string,
    table: string,
    conditions?: Record<string, unknown>,
  ): Promise<unknown> {
    assertTenantId(tenantId);
    assertScalars(conditions);

    const qualifiedTable = `${escapeIdentifier(this.databaseName)}.${escapeIdentifier(table)}`;
    const whereClauses: string[] = [`tenant_id = ?`];
    const values: unknown[] = [tenantId];

    if (conditions) {
      for (const [col, val] of Object.entries(conditions)) {
        whereClauses.push(`${escapeIdentifier(col)} = ?`);
        values.push(val);
      }
    }

    const sql = `DELETE FROM ${qualifiedTable} WHERE ${whereClauses.join(" AND ")}`;
    return this.pool.query(sql, values);
  }

  /**
   * Executes raw SQL without any tenant scoping. The caller is fully responsible
   * for including appropriate WHERE tenant_id = ? clauses.
   *
   * WARNING: This method does NOT inject tenant_id. Use scopedSelect/scopedInsert
   * for automatically scoped operations.
   */
  async unscopedRawQuery(sql: string, params?: unknown[]): Promise<unknown> {
    return this.pool.query(sql, params);
  }

  async purgeTenantData(tenantId: string): Promise<PurgeResult> {
    assertTenantId(tenantId);

    // Discover all tables, not views, that have a tenant_id column in this database.
    const [tableRows] = await this.pool.query(
      `SELECT c.TABLE_NAME AS TABLE_NAME FROM INFORMATION_SCHEMA.COLUMNS c
       JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
       WHERE c.COLUMN_NAME = 'tenant_id' AND c.TABLE_SCHEMA = ? AND t.TABLE_TYPE <> 'VIEW'`,
      [this.databaseName],
    ) as [Array<{ TABLE_NAME: string }>, unknown];

    const results = await Promise.allSettled(
      tableRows.map(async (row) => {
        const qualifiedTable = `${escapeIdentifier(this.databaseName)}.${escapeIdentifier(row.TABLE_NAME)}`;
        try {
          const [result] = await this.pool.query(
            `DELETE FROM ${qualifiedTable} WHERE tenant_id = ?`,
            [tenantId],
          ) as [{ affectedRows?: number }, unknown];
          return { table: row.TABLE_NAME, rowsDeleted: result.affectedRows ?? 0 };
        } catch (error) {
          throw { table: row.TABLE_NAME, error };
        }
      }),
    );

    return aggregatePurgeResults(results);
  }

  /** Returns adapter statistics. */
  getStats(): AdapterStats {
    return { strategy: "shared" };
  }
}
