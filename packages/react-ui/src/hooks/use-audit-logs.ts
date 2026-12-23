import { useCallback } from "react";
import type { AuditEntry } from "@stratum-hq/core";
import { useTenant } from "./use-tenant.js";
import { useStratum } from "../provider.js";
import { useTenantData } from "./use-tenant-data.js";

export type { AuditEntry };

const NO_ENTRIES: AuditEntry[] = [];

export function useAuditLogs(limit: number = 20) {
  const { tenant } = useTenant();
  const { apiCall } = useStratum();
  const tenantId = tenant?.id;

  const load = useCallback(async () => {
    const data = await apiCall<AuditEntry[]>(
      `/api/v1/audit-logs?tenant_id=${encodeURIComponent(tenantId!)}&limit=${limit}`,
    );
    return Array.isArray(data) ? data : [];
  }, [tenantId, apiCall, limit]);

  const { data: entries, loading, error, refresh } = useTenantData(tenantId ? load : null, NO_ENTRIES);
  return { entries, loading: loading || !tenantId, error, refresh };
}
