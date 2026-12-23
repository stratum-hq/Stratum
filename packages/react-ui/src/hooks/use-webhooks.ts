import { useState, useEffect, useCallback, useRef } from "react";
import { useTenant } from "./use-tenant.js";
import { useStratum } from "../provider.js";

export interface WebhookEntry {
  id: string;
  tenant_id: string | null;
  url: string;
  events: string[];
  active: boolean;
  secret: string;
  created_at: string;
}

export interface WebhookTestResult {
  success: boolean;
  response_code?: number;
  error?: string;
}

export function useWebhooks() {
  const { tenant } = useTenant();
  const { apiCall } = useStratum();
  const [webhooks, setWebhooks] = useState<WebhookEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // The refresh function of the current tenant (null after unmount) and its request.
  const activeRef = useRef<(() => Promise<void>) | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    // A create or delete can end after a tenant change or unmount.
    if (!tenant || activeRef.current !== refresh) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    const { signal } = request;
    setLoading(true);
    setError(null);
    try {
      const data = await apiCall<WebhookEntry[]>(`/api/v1/webhooks?tenant_id=${encodeURIComponent(tenant.id)}`, { signal });
      if (signal.aborted) return;
      setWebhooks(Array.isArray(data) ? data : []);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [tenant?.id, apiCall]);

  useEffect(() => {
    activeRef.current = refresh;
    setWebhooks([]);
    refresh();
    return () => {
      activeRef.current = null;
      requestRef.current?.abort();
    };
  }, [refresh]);

  /**
   * Creates a webhook for the current tenant. The control plane signs each delivery with
   * `secret` and refuses a request without one: it needs 16 to 255 characters.
   */
  const createWebhook = useCallback(async (url: string, events: string[], secret?: string) => {
    if (!tenant) return;
    await apiCall("/api/v1/webhooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant_id: tenant.id, url, events, secret }),
    });
    await refresh();
  }, [tenant?.id, apiCall, refresh]);

  const deleteWebhook = useCallback(async (id: string) => {
    await apiCall(`/api/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
    await refresh();
  }, [apiCall, refresh]);

  const testWebhook = useCallback(async (id: string): Promise<WebhookTestResult> => {
    return apiCall<WebhookTestResult>(`/api/v1/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" });
  }, [apiCall]);

  return { webhooks, loading, error, refresh, createWebhook, deleteWebhook, testWebhook };
}
