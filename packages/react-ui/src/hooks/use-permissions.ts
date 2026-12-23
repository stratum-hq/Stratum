import { useCallback, useMemo } from "react";
import type { ResolvedPermission } from "@stratum-hq/core";
import { useStratum } from "../provider.js";
import { useTenant } from "./use-tenant.js";
import { useAncestorNames } from "./use-ancestor-names.js";
import { useTenantData } from "./use-tenant-data.js";

export interface PermissionWithSource extends ResolvedPermission {
  /**
   * Name of the tenant that set the policy. Absent while the ancestors request
   * is pending, or when it failed.
   */
  source_tenant_name?: string;
}

const NO_PERMISSIONS: ResolvedPermission[] = [];

export function usePermissions() {
  const { apiCall } = useStratum();
  const { tenant } = useTenant();
  const sourceNames = useAncestorNames();

  const loadPermissions = useCallback(
    async () =>
      Object.values(
        await apiCall<Record<string, ResolvedPermission>>(
          `/api/v1/tenants/${encodeURIComponent(tenant!.id)}/permissions`,
        ),
      ),
    [apiCall, tenant],
  );
  const { data: permissions, loading, error, refresh: fetchPermissions } = useTenantData(
    tenant ? loadPermissions : null,
    NO_PERMISSIONS,
  );

  const namedPermissions = useMemo<PermissionWithSource[]>(
    () =>
      permissions.map((perm) => {
        const name = sourceNames[perm.source_tenant_id];
        return name ? { ...perm, source_tenant_name: name } : perm;
      }),
    [permissions, sourceNames],
  );

  const createPermission = useCallback(
    async (key: string, value: unknown, mode: string, revocationMode: string) => {
      if (!tenant) return;
      await apiCall(`/api/v1/tenants/${encodeURIComponent(tenant.id)}/permissions`, {
        method: "POST",
        body: JSON.stringify({ key, value, mode, revocation_mode: revocationMode }),
      });
      await fetchPermissions();
    },
    [apiCall, tenant, fetchPermissions],
  );

  const deletePermission = useCallback(
    async (policyId: string) => {
      if (!tenant) return;
      await apiCall(`/api/v1/tenants/${encodeURIComponent(tenant.id)}/permissions/${encodeURIComponent(policyId)}`, {
        method: "DELETE",
      });
      await fetchPermissions();
    },
    [apiCall, tenant, fetchPermissions],
  );

  return { permissions: namedPermissions, loading, error, refresh: fetchPermissions, createPermission, deletePermission };
}
