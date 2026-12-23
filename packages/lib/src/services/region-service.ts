import pg from "pg";
import { withClient, withTransaction } from "../pool-helpers.js";
import { parseInput } from "../validation.js";
import {
  CreateRegionInputSchema,
  UpdateRegionInputSchema,
  RegionAlreadyExistsError,
  RegionInUseError,
  RegionNotActiveError,
  RegionNotFoundError,
  TenantNotFoundError,
} from "@stratum-hq/core";
import type { Region, CreateRegionInput, UpdateRegionInput } from "@stratum-hq/core";

// listRegions returns the URL, so it must not carry credentials.
const createUrlSchema = CreateRegionInputSchema.pick({ control_plane_url: true });
const updateUrlSchema = UpdateRegionInputSchema.pick({ control_plane_url: true });

export async function createRegion(pool: pg.Pool, input: CreateRegionInput): Promise<Region> {
  parseInput(createUrlSchema, input);
  return withClient(pool, async (client) => {
    const res = await client.query(
      `INSERT INTO regions (display_name, slug, control_plane_url, is_primary, status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, display_name, slug, control_plane_url, NULL as database_url, is_primary, status, metadata, created_at::text, updated_at::text`,
      [input.display_name, input.slug, input.control_plane_url ?? null, input.is_primary ?? false, input.status ?? "active", JSON.stringify(input.metadata ?? {})],
    );
    return res.rows[0] as Region;
  }).catch((err: unknown) => {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "23505") {
      throw new RegionAlreadyExistsError(input.slug);
    }
    throw err;
  });
}

export async function getRegion(pool: pg.Pool, id: string): Promise<Region> {
  return withClient(pool, async (client) => {
    const res = await client.query(
      `SELECT id, display_name, slug, control_plane_url, NULL as database_url, is_primary, status, metadata, created_at::text, updated_at::text
       FROM regions WHERE id = $1`,
      [id],
    );
    if (res.rows.length === 0) {
      throw new RegionNotFoundError(id);
    }
    return res.rows[0] as Region;
  });
}

export async function listRegions(pool: pg.Pool): Promise<Region[]> {
  return withClient(pool, async (client) => {
    const res = await client.query(
      `SELECT id, display_name, slug, control_plane_url, NULL as database_url, is_primary, status, metadata, created_at::text, updated_at::text
       FROM regions ORDER BY created_at ASC`,
    );
    return res.rows as Region[];
  });
}

export async function updateRegion(pool: pg.Pool, id: string, input: UpdateRegionInput): Promise<Region> {
  parseInput(updateUrlSchema, input);
  return withTransaction(pool, async (client) => {
    const existing = await client.query(`SELECT id FROM regions WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      throw new RegionNotFoundError(id);
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (input.display_name !== undefined) {
      sets.push(`display_name = $${idx++}`);
      values.push(input.display_name);
    }
    if (input.control_plane_url !== undefined) {
      sets.push(`control_plane_url = $${idx++}`);
      values.push(input.control_plane_url);
    }
    if (input.status !== undefined) {
      sets.push(`status = $${idx++}`);
      values.push(input.status);
    }
    if (input.metadata !== undefined) {
      sets.push(`metadata = $${idx++}`);
      values.push(JSON.stringify(input.metadata));
    }

    if (sets.length === 0) {
      // No changes: return existing
      const current = await client.query(
        `SELECT id, display_name, slug, control_plane_url, NULL as database_url, is_primary, status, metadata, created_at::text, updated_at::text
         FROM regions WHERE id = $1`,
        [id],
      );
      return current.rows[0] as Region;
    }

    sets.push(`updated_at = now()`);
    values.push(id);

    const res = await client.query(
      `UPDATE regions SET ${sets.join(", ")} WHERE id = $${idx}
       RETURNING id, display_name, slug, control_plane_url, NULL as database_url, is_primary, status, metadata, created_at::text, updated_at::text`,
      values,
    );

    return res.rows[0] as Region;
  });
}

export async function deleteRegion(pool: pg.Pool, id: string): Promise<void> {
  return withTransaction(pool, async (client) => {
    const res = await client.query(`DELETE FROM regions WHERE id = $1`, [id]);
    if (res.rowCount === 0) {
      throw new RegionNotFoundError(id);
    }
  }).catch((err: unknown) => {
    // The foreign key of tenants.region_id refuses the delete for a tenant in
    // any status, including one that a concurrent transaction moves in.
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "23503") {
      throw new RegionInUseError(id);
    }
    throw err;
  });
}

/**
 * Requires the region that a tenant is about to be assigned to to be active.
 * FOR SHARE holds its status until commit, so a concurrent drain or delete waits.
 */
export async function assertRegionActive(client: pg.PoolClient, id: string): Promise<void> {
  const res = await client.query<{ status: string }>(`SELECT status FROM regions WHERE id = $1 FOR SHARE`, [id]);
  if (res.rows.length === 0) {
    throw new RegionNotFoundError(id);
  }
  if (res.rows[0].status !== "active") {
    throw new RegionNotActiveError(id);
  }
}

export async function migrateRegion(pool: pg.Pool, tenantId: string, newRegionId: string): Promise<void> {
  return withTransaction(pool, async (client) => {
    // Verify tenant exists
    const tenantRes = await client.query(`SELECT id FROM tenants WHERE id = $1 AND status != 'archived'`, [tenantId]);
    if (tenantRes.rows.length === 0) {
      throw new TenantNotFoundError(tenantId);
    }

    await assertRegionActive(client, newRegionId);

    await client.query(
      `UPDATE tenants SET region_id = $2, updated_at = now() WHERE id = $1`,
      [tenantId, newRegionId],
    );
  });
}
