import pg from "pg";
import { TenantDomainNameSchema } from "@stratum-hq/core";
import type { TenantNode } from "@stratum-hq/core";
import { withClient } from "../pool-helpers.js";
import { parseInput } from "../validation.js";
import { normalizeDomain } from "./tenant-domain-service.js";

/** What a host asks for: the tenant with a slug, or the tenant with a verified custom domain. */
export type HostLookup = { slug: string } | { domain: string };

/**
 * Return the lookup for `host`, or null when no tenant can have this host.
 * The host can have a port. Throws ValidationError when a base domain is not a
 * domain name, because that is an error of the application and not of the request.
 */
export function parseHost(host: unknown, baseDomains: string[]): HostLookup | null {
  const bases = baseDomains.map((base) => {
    const name = typeof base === "string" ? normalizeDomain(base) : base;
    // RFC 6761 section 6.3 reserves localhost for the local computer. It is the
    // only base domain with one label.
    return name === "localhost" ? name : parseInput(TenantDomainNameSchema, name);
  });
  if (typeof host !== "string") return null;

  const parsed = TenantDomainNameSchema.safeParse(normalizeDomain(host.replace(/:\d*$/, "")));
  if (!parsed.success) return null;
  const name = parsed.data;

  const base = bases
    .filter((b) => name === b || name.endsWith(`.${b}`))
    .sort((a, b) => b.length - a.length)[0];
  if (base === undefined) return { domain: name };
  if (name === base) return null;

  const label = name.slice(0, -(base.length + 1));
  // A slug cannot contain "-", and a host name cannot contain "_".
  return label.includes(".") ? null : { slug: label.replace(/-/g, "_") };
}

/**
 * Return the active or suspended tenant of `host`, or null.
 * getTenantBySlug does not fit: it throws for a suspended tenant.
 */
export async function resolveTenantByHost(
  pool: pg.Pool,
  host: string,
  options: { baseDomains?: string[] } = {},
): Promise<TenantNode | null> {
  const lookup = parseHost(host, options.baseDomains ?? []);
  if (!lookup) return null;

  const [sql, value] =
    "slug" in lookup
      ? [`SELECT t.* FROM tenants t WHERE t.slug = $1`, lookup.slug]
      : [
          `SELECT t.* FROM tenants t JOIN tenant_domains d ON d.tenant_id = t.id
            WHERE d.domain = $1 AND d.verified_at IS NOT NULL`,
          lookup.domain,
        ];
  return withClient(pool, async (client) => {
    const res = await client.query<TenantNode>(`${sql} AND t.status IN ('active', 'suspended')`, [value]);
    return res.rows[0] ?? null;
  });
}
