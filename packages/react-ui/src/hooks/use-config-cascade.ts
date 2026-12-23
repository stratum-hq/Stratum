/**
 * useConfigCascade: fetches resolved config for a tenant and its children,
 * enabling a visual comparison of how config values flow down the hierarchy.
 *
 * ┌──────────────────┐       ┌──────────────────┐
 * │  Parent Config   │ ───▶  │  Child Config     │
 * │  max_users: 1000 │       │  max_users: 1000  │ ← inherited
 * │  brand_color: …  │       │  brand_color: …   │ ← own (overridden)
 * └──────────────────┘       └──────────────────┘
 */

import { useCallback } from "react";
import { useTenant } from "./use-tenant.js";
import { useStratum } from "../provider.js";
import { useTenantData } from "./use-tenant-data.js";

export interface CascadeConfigEntry {
  key: string;
  value: unknown;
  source_tenant_id: string;
  inherited: boolean;
  locked: boolean;
  /** True when a sensitive value inherited from an ancestor was withheld by the API. */
  masked?: boolean;
}

export interface CascadeChild {
  id: string;
  name: string;
  slug: string;
  config: CascadeConfigEntry[];
}

export interface ConfigCascadeData {
  parent: {
    id: string;
    name: string;
    slug: string;
    config: CascadeConfigEntry[];
  };
  children: CascadeChild[];
}

export function useConfigCascade() {
  const { tenant } = useTenant();
  const { apiCall } = useStratum();

  const load = useCallback(async (): Promise<ConfigCascadeData | null> => {
    if (!tenant) return null;
    // Fetch parent config + children list in parallel
    const [configRes, childrenRes] = await Promise.all([
      apiCall<Record<string, CascadeConfigEntry>>(
        `/api/v1/tenants/${encodeURIComponent(tenant.id)}/config`,
      ),
      apiCall<Array<{ id: string; name: string; slug: string }>>(
        `/api/v1/tenants/${encodeURIComponent(tenant.id)}/descendants`,
      ).catch(() => [] as Array<{ id: string; name: string; slug: string }>),
    ]);

    // Transform parent config to array
    const parentConfig = Object.entries(configRes).map(
      ([key, entry]) => ({ ...entry, key }),
    );

    // Get direct children only (depth = parent.depth + 1)
    // The descendants endpoint returns all descendants, so filter to direct children
    const directChildren = Array.isArray(childrenRes)
      ? childrenRes.filter(
          (c: Record<string, unknown>) =>
            (c as { parent_id?: string }).parent_id === tenant.id ||
            (c as { depth?: number }).depth ===
              (tenant.depth ?? 0) + 1,
        )
      : [];

    // Fetch config for each direct child (limit to first 5 for performance)
    const childConfigs = await Promise.all(
      directChildren.slice(0, 5).map(async (child) => {
        try {
          const childConfig = await apiCall<
            Record<string, CascadeConfigEntry>
          >(`/api/v1/tenants/${encodeURIComponent(child.id)}/config`);
          return {
            id: child.id,
            name: child.name,
            slug: child.slug,
            config: Object.entries(childConfig).map(
              ([key, entry]) => ({ ...entry, key }),
            ),
          };
        } catch {
          return {
            id: child.id,
            name: child.name,
            slug: child.slug,
            config: [],
          };
        }
      }),
    );

    return {
      parent: {
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        config: parentConfig,
      },
      children: childConfigs,
    };
  }, [tenant?.id, apiCall]);

  const { data, loading, error, refresh } = useTenantData(tenant ? load : null, null);
  return { data, loading: loading || !tenant, error, refresh };
}
