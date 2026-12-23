import { useCallback, useEffect, useRef, useState } from "react";

interface Loaded<T> {
  /** The `load` function that produced this state. */
  owner: (() => Promise<T>) | null;
  data: T;
  loading: boolean;
  error: Error | null;
}

/**
 * Loads data for the current tenant and never returns data of another one.
 *
 * `load` identifies the tenant: memoize it with useCallback, and pass null
 * while there is no tenant. A response counts only when it answers the latest
 * request of the current `load`. After a change, `data` is `empty` from the
 * first render on, before the new response arrives.
 *
 * @param empty - The value without data. Use a constant, not a new object per render.
 */
export function useTenantData<T>(load: (() => Promise<T>) | null, empty: T) {
  const [state, setState] = useState<Loaded<T>>({ owner: null, data: empty, loading: false, error: null });
  // The load function of the mounted tenant, and the number of its last request.
  const activeRef = useRef<typeof load>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    // A write can end, and refresh, after a tenant change or unmount.
    if (!load || activeRef.current !== load) return;
    const request = ++requestRef.current;
    setState((prev) => ({ owner: load, data: prev.owner === load ? prev.data : empty, loading: true, error: null }));
    try {
      const data = await load();
      if (request === requestRef.current) setState({ owner: load, data, loading: false, error: null });
    } catch (err) {
      if (request !== requestRef.current) return;
      const error = err instanceof Error ? err : new Error(String(err));
      setState((prev) => ({ ...prev, loading: false, error }));
    }
  }, [load, empty]);

  useEffect(() => {
    activeRef.current = load;
    refresh();
    return () => {
      activeRef.current = null;
      requestRef.current++;
    };
  }, [load, refresh]);

  const current = state.owner === load;
  return {
    data: current ? state.data : empty,
    loading: current ? state.loading : load !== null,
    error: current ? state.error : null,
    refresh,
  };
}
