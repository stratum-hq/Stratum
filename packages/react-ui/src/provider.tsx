import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { TenantNode, ResolvedTenantContext, ResolvedConfig, ResolvedPermission } from "@stratum-hq/core";
import { defaultMessages, type Messages } from "./i18n.js";
import { useToast } from "./hooks/use-toast.js";
import type { UseToastReturn } from "./hooks/use-toast.js";
import { ToastContainer } from "./components/ToastContainer.js";

export interface StratumProviderProps {
  /**
   * Base URL requests are sent to. In a browser app, point this at a
   * same-origin server-side proxy that authenticates the user and adds the
   * control-plane API key, for example "/api/stratum".
   */
  controlPlaneUrl: string;
  /**
   * Sent as X-API-Key on every request. Anything passed here is readable by
   * whoever loads the page, so never pass a control-plane API key from browser
   * code (including NEXT_PUBLIC_, REACT_APP_ or VITE_ variables). Omit it and
   * use a server-side proxy instead.
   */
  apiKey?: string;
  initialTenantId?: string;
  /** Partial message overrides merged on top of `defaultMessages`. */
  messages?: Messages;
  children: ReactNode;
}

export interface StratumContextValue {
  currentTenant: TenantNode | null;
  tenantContext: ResolvedTenantContext | null;
  loading: boolean;
  error: Error | null;
  switchTenant: (tenantId: string) => Promise<void>;
  apiCall: <T>(path: string, options?: RequestInit) => Promise<T>;
  /** Resolved messages (user overrides merged with defaults). */
  messages: Record<string, string>;
  /** Toast notification system */
  toast: UseToastReturn["toast"];
}

const StratumContext = createContext<StratumContextValue | null>(null);

/** @internal Exported for Storybook / testing mock providers. */
export { StratumContext };

export function StratumProvider({
  controlPlaneUrl,
  apiKey,
  initialTenantId,
  messages: userMessages,
  children,
}: StratumProviderProps) {
  const { toasts, toast, dismiss } = useToast();

  const [currentTenant, setCurrentTenant] = useState<TenantNode | null>(null);
  const [tenantContext, setTenantContext] = useState<ResolvedTenantContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const mergedMessages = useMemo<Record<string, string>>(
    () => ({ ...defaultMessages, ...userMessages }),
    [userMessages],
  );

  const baseUrl = controlPlaneUrl.replace(/\/$/, "");

  const apiCall = useCallback(
    async <T,>(path: string, options?: RequestInit): Promise<T> => {
      const headers: Record<string, string> = {};
      if (apiKey) {
        headers["X-API-Key"] = apiKey;
      }
      // Only set Content-Type for requests that have a body
      if (options?.body) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
          ...headers,
          ...options?.headers,
        },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: { message: res.statusText } })) as { error?: { message?: string } };
        throw new Error(body.error?.message || `API error: ${res.status}`);
      }
      // 204 No Content: return empty object instead of trying to parse JSON
      if (res.status === 204) {
        return {} as T;
      }
      return res.json() as Promise<T>;
    },
    [baseUrl, apiKey],
  );

  // The requests of the last selection. A new selection cancels them.
  const selectionRef = useRef<AbortController | null>(null);

  const switchTenant = useCallback(
    async (tenantId: string) => {
      selectionRef.current?.abort();
      const selection = new AbortController();
      selectionRef.current = selection;
      const { signal } = selection;
      setLoading(true);
      setError(null);
      try {
        const tenant = await apiCall<TenantNode>(`/api/v1/tenants/${encodeURIComponent(tenantId)}`, { signal });
        if (signal.aborted) return;
        const [config, permissions] = await Promise.all([
          apiCall<ResolvedConfig>(`/api/v1/tenants/${encodeURIComponent(tenantId)}/config`, { signal }),
          apiCall<Record<string, ResolvedPermission>>(`/api/v1/tenants/${encodeURIComponent(tenantId)}/permissions`, { signal }),
        ]);
        if (signal.aborted) return;
        setCurrentTenant(tenant);
        setTenantContext({
          tenant_id: tenant.id,
          ancestry_path: tenant.ancestry_path,
          depth: tenant.depth,
          resolved_config: config as Record<string, unknown>,
          resolved_permissions: permissions,
          isolation_strategy: tenant.isolation_strategy,
        });
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [apiCall],
  );

  useEffect(() => {
    if (initialTenantId) {
      switchTenant(initialTenantId);
    }
  }, [initialTenantId, switchTenant]);

  // StrictMode unmounts and mounts again at once. The microtask runs after that,
  // so a selection that a child made on mount is not lost.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) selectionRef.current?.abort();
      });
    };
  }, []);

  return (
    <StratumContext.Provider
      value={{ currentTenant, tenantContext, loading, error, switchTenant, apiCall, messages: mergedMessages, toast }}
    >
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </StratumContext.Provider>
  );
}

export function useStratum(): StratumContextValue {
  const ctx = useContext(StratumContext);
  if (!ctx) {
    throw new Error("useStratum must be used within a <StratumProvider>");
  }
  return ctx;
}
