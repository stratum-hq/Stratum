import pg from "pg";
import { TenantDomainConflictError, TenantDomainNameSchema, TenantDomainNotFoundError, TenantNotFoundError } from "@stratum-hq/core";
import type { TenantDomain } from "@stratum-hq/core";
import { withClient, withTransaction } from "../pool-helpers.js";
import { parseInput } from "../validation.js";
import { loadActiveTenant } from "./tenant-service.js";

const COLUMNS = "id, tenant_id, domain, verified_at, created_at";

interface TenantDomainRow {
  id: string;
  tenant_id: string;
  domain: string;
  verified_at: Date | null;
  created_at: Date;
}

function toTenantDomain(row: TenantDomainRow): TenantDomain {
  return { ...row, verified_at: row.verified_at?.toISOString() ?? null, created_at: row.created_at.toISOString() };
}

/**
 * Return the stored form of a domain name: lower case and without a final dot.
 * Only ASCII letters change, so that no other character turns into an ASCII
 * letter and passes the syntax check.
 */
export function normalizeDomain(domain: string): string {
  return domain.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/\.$/, "");
}

/** Return the stored form of `domain`, or throw ValidationError when it is not a domain name. */
function parseDomain(domain: string): string {
  return parseInput(TenantDomainNameSchema, typeof domain === "string" ? normalizeDomain(domain) : domain);
}

async function requireTenant(client: pg.PoolClient, tenantId: string): Promise<void> {
  const res = await client.query(`SELECT 1 FROM tenants WHERE id = $1`, [tenantId]);
  if (res.rows.length === 0) {
    throw new TenantNotFoundError(tenantId);
  }
}

/** Change a unique violation into TenantDomainConflictError. */
function toConflict(domain: string): (err: unknown) => never {
  return (err) => {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "23505") {
      throw new TenantDomainConflictError(domain);
    }
    throw err;
  };
}

export async function addTenantDomain(pool: pg.Pool, tenantId: string, domain: string): Promise<TenantDomain> {
  const name = parseDomain(domain);
  return withTransaction(pool, async (client) => {
    await loadActiveTenant(client, tenantId);
    const res = await client.query<TenantDomainRow>(
      `INSERT INTO tenant_domains (tenant_id, domain) VALUES ($1, $2) RETURNING ${COLUMNS}`,
      [tenantId, name],
    );
    return toTenantDomain(res.rows[0]);
  }).catch(toConflict(name));
}

/**
 * Set the domain to verified. `changed` is false when the tenant had already
 * verified it, so that the caller records each verification only once.
 */
export async function verifyTenantDomain(
  pool: pg.Pool,
  tenantId: string,
  domain: string,
): Promise<{ domain: TenantDomain; changed: boolean }> {
  const name = parseDomain(domain);
  return withTransaction(pool, async (client) => {
    await loadActiveTenant(client, tenantId);
    // The row lock makes a parallel call for this row wait and then match no row. The partial
    // unique index on domain lets only one tenant pass, also when two verify at once.
    const res = await client.query<TenantDomainRow>(
      `UPDATE tenant_domains SET verified_at = now()
        WHERE tenant_id = $1 AND domain = $2 AND verified_at IS NULL RETURNING ${COLUMNS}`,
      [tenantId, name],
    );
    if (res.rows.length > 0) {
      return { domain: toTenantDomain(res.rows[0]), changed: true };
    }
    const current = await client.query<TenantDomainRow>(
      `SELECT ${COLUMNS} FROM tenant_domains WHERE tenant_id = $1 AND domain = $2 AND verified_at IS NOT NULL`,
      [tenantId, name],
    );
    if (current.rows.length === 0) {
      throw new TenantDomainNotFoundError(name);
    }
    return { domain: toTenantDomain(current.rows[0]), changed: false };
  }).catch(toConflict(name));
}

/** Remove the domain and return the row that this call removed. */
export async function removeTenantDomain(pool: pg.Pool, tenantId: string, domain: string): Promise<TenantDomain> {
  const name = parseDomain(domain);
  return withClient(pool, async (client) => {
    await requireTenant(client, tenantId);
    const res = await client.query<TenantDomainRow>(
      `DELETE FROM tenant_domains WHERE tenant_id = $1 AND domain = $2 RETURNING ${COLUMNS}`,
      [tenantId, name],
    );
    if (res.rows.length === 0) {
      throw new TenantDomainNotFoundError(name);
    }
    return toTenantDomain(res.rows[0]);
  });
}

export async function listTenantDomains(pool: pg.Pool, tenantId: string): Promise<TenantDomain[]> {
  return withClient(pool, async (client) => {
    await requireTenant(client, tenantId);
    const res = await client.query<TenantDomainRow>(
      `SELECT ${COLUMNS} FROM tenant_domains WHERE tenant_id = $1 ORDER BY domain`,
      [tenantId],
    );
    return res.rows.map(toTenantDomain);
  });
}
