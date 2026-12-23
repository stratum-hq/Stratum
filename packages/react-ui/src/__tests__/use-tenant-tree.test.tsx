import React, { StrictMode } from "react";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { PaginationSchema, type TenantNode } from "@stratum-hq/core";
import { StratumContext, type StratumContextValue } from "../provider.js";
import { useTenantTree, type TenantTreeNode } from "../hooks/use-tenant-tree.js";

afterEach(() => {
  cleanup();
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function tenant(n: number, parent: number | null): TenantNode {
  return {
    id: uuid(n),
    name: `Tenant ${n}`,
    slug: `tenant_${n}`,
    parent_id: parent === null ? null : uuid(parent),
    sort_order: 0,
    created_at: "2024-01-01T00:00:00.000Z",
  } as TenantNode;
}

/** Answers GET /api/v1/tenants as listTenants does: by ID, from the cursor, one page at a time. */
function listPage(tenants: TenantNode[], path: string) {
  const query = PaginationSchema.parse(Object.fromEntries(new URL(path, "http://cp.example").searchParams));
  const rest = tenants
    .filter((t) => !query.cursor || t.id > query.cursor)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const data = rest.slice(0, query.limit);
  const has_more = rest.length > data.length;
  return { data, has_more, next_cursor: has_more ? data[data.length - 1].id : null };
}

let hook: ReturnType<typeof useTenantTree>;
function Probe({ rootId }: { rootId?: string }) {
  hook = useTenantTree(rootId);
  return null;
}

function ui(apiCall: (path: string, options?: RequestInit) => Promise<unknown>, rootId?: string) {
  const value = { currentTenant: null, apiCall, messages: {} } as unknown as StratumContextValue;
  return (
    <StrictMode>
      <StratumContext.Provider value={value}>
        <Probe rootId={rootId} />
      </StratumContext.Provider>
    </StrictMode>
  );
}

const count = (nodes: TenantTreeNode[]): number => nodes.reduce((sum, n) => sum + 1 + count(n.children), 0);

describe("useTenantTree", () => {
  it("loads every page, also when a parent is on a later page than its child", async () => {
    // Tenant 260 is the only root, so its ID puts it on the last page.
    const tenants = Array.from({ length: 259 }, (_, i) => tenant(i + 1, 260)).concat(tenant(260, null));
    render(ui(async (path) => listPage(tenants, path)));

    await waitFor(() => expect(hook.tree).not.toHaveLength(0));
    expect(hook.tree.map((n) => n.name)).toEqual(["Tenant 260"]);
    expect(count(hook.tree)).toBe(260);
    expect(hook.loading).toBe(false);
    expect(hook.error).toBeNull();
  });

  it("shows a tenant whose parent is not in the result as a root", async () => {
    const tenants = [tenant(1, null), tenant(2, 99), tenant(3, 2)];
    render(ui(async (path) => listPage(tenants, path)));

    await waitFor(() => expect(hook.tree.map((n) => n.name)).toEqual(["Tenant 1", "Tenant 2"]));
    expect(hook.tree[1].children.map((n) => n.name)).toEqual(["Tenant 3"]);
  });

  it("stops when a server ignores the cursor, and lists each tenant once", async () => {
    const tenants = Array.from({ length: 150 }, (_, i) => tenant(i + 1, null));
    const apiCall = vi.fn(async (_path: string) => listPage(tenants, "/api/v1/tenants"));
    render(ui(apiCall));

    await waitFor(() => expect(hook.tree).toHaveLength(50));
  });

  it("keeps the tree of the current root when the previous one answers last", async () => {
    const answers: Array<{ path: string; resolve: (rows: TenantNode[]) => void }> = [];
    const apiCall = (path: string) => new Promise((resolve) => answers.push({ path, resolve }));
    const { rerender } = render(ui(apiCall, uuid(1)));
    rerender(ui(apiCall, uuid(2)));

    const answer = (root: number, child: number) =>
      act(async () => answers.filter((a) => a.path.includes(uuid(root))).forEach((a) => a.resolve([tenant(child, root)])));
    await answer(2, 20);
    await answer(1, 10);

    expect(hook.tree.map((n) => n.name)).toEqual(["Tenant 20"]);
    expect(hook.loading).toBe(false);
  });

  it("loads no further page after unmount", async () => {
    const tenants = Array.from({ length: 150 }, (_, i) => tenant(i + 1, null));
    let answer = () => {};
    const apiCall = vi.fn(
      (path: string) => new Promise((resolve) => (answer = () => resolve(listPage(tenants, path)))),
    );
    const { unmount } = render(ui(apiCall));
    const calls = apiCall.mock.calls.length;
    const { refresh } = hook;
    unmount();
    await act(async () => {
      answer();
      await refresh();
    });
    expect(apiCall).toHaveBeenCalledTimes(calls);
  });
});
