import { useState, useEffect, useCallback, useRef } from "react";
import type { PaginatedResult, TenantNode } from "@stratum-hq/core";
import { useStratum } from "../provider.js";

export interface TenantTreeNode extends TenantNode {
  children: TenantTreeNode[];
  expanded: boolean;
}

/** The largest page that GET /api/v1/tenants returns. */
const PAGE_LIMIT = 100;

/** The order that the control plane keeps siblings in: the saved position, then the creation time. */
function bySavedOrder(a: TenantNode, b: TenantNode): number {
  return a.sort_order - b.sort_order || Date.parse(a.created_at) - Date.parse(b.created_at) || 0;
}

export function useTenantTree(rootId?: string) {
  const { apiCall } = useStratum();
  const [tree, setTree] = useState<TenantTreeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // Use a ref to track expanded IDs; avoids stale closures and
  // doesn't trigger re-renders or effect re-runs
  const expandedRef = useRef<Set<string>>(new Set());

  const buildTree = useCallback((nodes: TenantNode[], expanded: Set<string>): TenantTreeNode[] => {
    const ids = new Set(nodes.map((n) => n.id));
    const map = new Map<string | null, TenantTreeNode[]>();

    for (const node of nodes) {
      const treeNode: TenantTreeNode = { ...node, children: [], expanded: expanded.has(node.id) };
      // A tenant whose parent is not in the result is a root. With rootId, the root itself is not in it.
      const parentKey = node.parent_id && ids.has(node.parent_id) ? node.parent_id : null;
      if (!map.has(parentKey)) map.set(parentKey, []);
      map.get(parentKey)!.push(treeNode);
    }

    for (const siblings of map.values()) siblings.sort(bySavedOrder);

    function attachChildren(parent: TenantTreeNode): void {
      const children = map.get(parent.id) || [];
      parent.children = children;
      for (const child of children) {
        attachChildren(child);
      }
    }

    const roots = map.get(null) || [];
    for (const root of roots) {
      attachChildren(root);
    }
    return roots;
  }, []);

  // The fetch function of the current root (null after unmount) and its requests.
  const activeRef = useRef<(() => Promise<void>) | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const fetchTree = useCallback(async () => {
    // A caller can refresh after a root change or unmount, for example when a move ends late.
    if (activeRef.current !== fetchTree) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    const { signal } = request;
    setLoading(true);
    setError(null);
    try {
      const nodes = new Map<string, TenantNode>();
      let cursor: string | null = null;
      let next: string | null = null;
      do {
        cursor = next;
        const path: string = rootId
          ? `/api/v1/tenants/${encodeURIComponent(rootId)}/descendants`
          : `/api/v1/tenants?limit=${PAGE_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const res = await apiCall<TenantNode[] | PaginatedResult<TenantNode>>(path, { signal });
        if (signal.aborted) return;
        for (const node of Array.isArray(res) ? res : res.data) nodes.set(node.id, node);
        next = !Array.isArray(res) && res.has_more ? res.next_cursor : null;
        // The same cursor again means that the server ignores it.
      } while (next && next !== cursor);
      // Read current expanded state from the ref (never stale)
      const newTree = buildTree([...nodes.values()], expandedRef.current);
      setTree(newTree);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [apiCall, rootId, buildTree]);

  useEffect(() => {
    activeRef.current = fetchTree;
    setTree([]);
    fetchTree();
    return () => {
      activeRef.current = null;
      requestRef.current?.abort();
    };
  }, [fetchTree]);

  const toggleExpand = useCallback((nodeId: string) => {
    // Update the ref
    const next = new Set(expandedRef.current);
    if (next.has(nodeId)) {
      next.delete(nodeId);
    } else {
      next.add(nodeId);
    }
    expandedRef.current = next;

    // Update tree state
    setTree((prev) => {
      function toggle(nodes: TenantTreeNode[]): TenantTreeNode[] {
        return nodes.map((n) => {
          if (n.id === nodeId) return { ...n, expanded: !n.expanded };
          return { ...n, children: toggle(n.children) };
        });
      }
      return toggle(prev);
    });
  }, []);

  return { tree, loading, error, refresh: fetchTree, toggleExpand };
}
