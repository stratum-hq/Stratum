import React from "react";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { DragEndEvent } from "@dnd-kit/core";
import type { TenantNode } from "@stratum-hq/core";
import { StratumContext, type StratumContextValue } from "../provider.js";
import { DraggableTenantTree } from "../components/DraggableTenantTree.js";

// jsdom has no layout, so the tests end a drag through the handler that the tree gives to dnd-kit.
let endDrag: (event: DragEndEvent) => Promise<void>;
vi.mock("@dnd-kit/core", async (importActual) => {
  const actual = await importActual<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      endDrag = props.onDragEnd as typeof endDrag;
      return <actual.DndContext {...props} />;
    },
  };
});

afterEach(() => {
  cleanup();
});

function tenant(id: string, parentId: string | null, sortOrder: number, createdAt = "2024-01-01T00:00:00.000Z") {
  return {
    id,
    name: id,
    slug: id,
    status: "active",
    parent_id: parentId,
    isolation_strategy: "SHARED_RLS",
    sort_order: sortOrder,
    created_at: createdAt,
  } as TenantNode;
}

/** A control plane that keeps the order of the children of "root", as reorderTenant does. */
function makeServer(tenants: TenantNode[]) {
  const reorders: Array<{ id: string; position: number }> = [];
  const apiCall = vi.fn(async (path: string, options?: RequestInit) => {
    const id = path.match(/tenants\/([^/]+)\/reorder$/)?.[1];
    if (id) {
      const { position } = JSON.parse(options!.body as string) as { position: number };
      reorders.push({ id, position });
      const moved = tenants.find((t) => t.id === id)!;
      const order = tenants
        .filter((t) => t.parent_id === moved.parent_id && t.id !== id)
        .sort((a, b) => a.sort_order - b.sort_order);
      order.splice(position, 0, moved);
      order.forEach((t, i) => (t.sort_order = i));
      return moved;
    }
    return path.endsWith("/descendants") ? tenants.map((t) => ({ ...t })) : { data: tenants.map((t) => ({ ...t })) };
  });
  return { apiCall, reorders };
}

async function renderTree(tenants: TenantNode[], rootId?: string) {
  const server = makeServer(tenants);
  const value = {
    currentTenant: null,
    apiCall: server.apiCall,
    messages: {},
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  } as unknown as StratumContextValue;
  const view = render(
    <StratumContext.Provider value={value}>
      <DraggableTenantTree rootId={rootId} />
    </StratumContext.Provider>,
  );
  await waitFor(() => expect(view.getByRole("tree")).toBeInTheDocument());
  const names = () => view.getAllByRole("treeitem").map((el) => el.dataset.tenantId);
  const drag = (id: string, onto: string) =>
    act(() => endDrag({ active: { id }, over: { id: `drop-${onto}` } } as unknown as DragEndEvent));
  return { ...server, names, drag };
}

describe("DraggableTenantTree reorder", () => {
  // The API returns the tenants by ID, or by depth, not in the saved order.
  const children = (parentId: string | null) => [
    tenant("a", parentId, 2),
    tenant("b", parentId, 0),
    tenant("c", parentId, 1),
  ];

  it.each([
    ["with rootId", "root"],
    ["without rootId", undefined],
  ])("shows siblings in the saved order %s", async (_name, rootId) => {
    const { names } = await renderTree(children(rootId ?? null), rootId);
    expect(names()).toEqual(["b", "c", "a"]);
  });

  it("orders siblings that were never reordered by creation time, as the control plane does", async () => {
    const { names } = await renderTree(
      [tenant("a", "root", 0, "2024-03-01T00:00:00.000Z"), tenant("b", "root", 0, "2024-01-01T00:00:00.000Z")],
      "root",
    );
    expect(names()).toEqual(["b", "a"]);
  });

  it.each([
    ["with rootId", "root"],
    ["without rootId", undefined],
  ])("sends the position where the user dropped a top-level tenant %s", async (_name, rootId) => {
    const { names, drag, reorders } = await renderTree(children(rootId ?? null), rootId);

    await drag("b", "a");
    expect(reorders).toEqual([{ id: "b", position: 2 }]);
    await waitFor(() => expect(names()).toEqual(["c", "a", "b"]));

    await drag("b", "a");
    expect(reorders[1]).toEqual({ id: "b", position: 1 });
    await waitFor(() => expect(names()).toEqual(["c", "b", "a"]));
  });
});
