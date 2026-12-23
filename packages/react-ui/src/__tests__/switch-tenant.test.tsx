import React, { StrictMode } from "react";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StratumProvider, useStratum, type StratumContextValue } from "../provider.js";

interface PendingRequest {
  path: string;
  signal: AbortSignal | null | undefined;
  respond: (body: unknown, status?: number) => Promise<void>;
}

let requests: PendingRequest[] = [];
let ctx: StratumContextValue;

// Each request waits until the test answers it, so the test sets the order of the responses.
beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          requests.push({
            path: new URL(url).pathname,
            signal: init?.signal,
            respond: (body, status = 200) =>
              act(async () => resolve(new Response(JSON.stringify(body), { status }))),
          });
        }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Probe() {
  ctx = useStratum();
  return null;
}

function renderProvider(initialTenantId?: string) {
  return render(
    <StrictMode>
      <StratumProvider controlPlaneUrl="http://cp.example" initialTenantId={initialTenantId}>
        <Probe />
      </StratumProvider>
    </StrictMode>,
  );
}

const open = (path: string) => requests.filter((r) => r.path === path && !r.signal?.aborted);

async function answer(id: string) {
  const tenant = { id, name: id, ancestry_path: id, depth: 0, isolation_strategy: "SHARED_RLS" };
  for (const r of requests.filter((r) => r.path === `/api/v1/tenants/${id}`)) await r.respond(tenant);
  for (const r of requests.filter((r) => r.path.startsWith(`/api/v1/tenants/${id}/`))) await r.respond({});
}

describe("StratumProvider.switchTenant", () => {
  it("ends on the last selected tenant when its response arrives first", async () => {
    renderProvider();
    act(() => void ctx.switchTenant("a"));
    act(() => void ctx.switchTenant("b"));

    await answer("b");
    await answer("a");

    expect(ctx.currentTenant?.id).toBe("b");
    expect(ctx.tenantContext?.tenant_id).toBe("b");
    expect(ctx.loading).toBe(false);
  });

  it("stays loading, with no error, while the last selection is pending", async () => {
    renderProvider();
    act(() => void ctx.switchTenant("a"));
    act(() => void ctx.switchTenant("b"));

    for (const r of requests.filter((r) => r.path === "/api/v1/tenants/a")) {
      await r.respond({ error: { message: "tenant a failed" } }, 500);
    }
    expect(ctx.loading).toBe(true);
    expect(ctx.error).toBeNull();

    await answer("b");
    expect(ctx.currentTenant?.id).toBe("b");
    expect(ctx.loading).toBe(false);
    expect(ctx.error).toBeNull();
  });

  it("keeps the error of the last selection when an earlier response arrives later", async () => {
    renderProvider();
    act(() => void ctx.switchTenant("a"));
    act(() => void ctx.switchTenant("b"));

    for (const r of requests.filter((r) => r.path === "/api/v1/tenants/b")) {
      await r.respond({ error: { message: "tenant b failed" } }, 500);
    }
    await answer("a");

    expect(ctx.error?.message).toBe("tenant b failed");
    expect(ctx.currentTenant).toBeNull();
    expect(ctx.loading).toBe(false);
  });

  it("loads the initial tenant under StrictMode", async () => {
    renderProvider("a");
    await answer("a");
    expect(ctx.currentTenant?.id).toBe("a");
    expect(ctx.loading).toBe(false);
  });

  it("cancels its requests on unmount", async () => {
    const { unmount } = renderProvider("a");
    expect(open("/api/v1/tenants/a")).toHaveLength(1);
    unmount();
    await waitFor(() => expect(open("/api/v1/tenants/a")).toHaveLength(0));
  });
});
