import React, { StrictMode } from "react";
import { render, cleanup, waitFor, act, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { CreateWebhookInputSchema, type TenantNode } from "@stratum-hq/core";
import { StratumContext, type StratumContextValue } from "../provider.js";
import { useWebhooks } from "../hooks/use-webhooks.js";
import { WebhookEditor } from "../components/WebhookEditor.js";

afterEach(() => {
  cleanup();
});

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const SHORTEST_SECRET = "s".repeat(16);

type ApiCall = (path: string, options?: RequestInit) => Promise<unknown>;

function withTenant(tenantId: string, apiCall: ApiCall, ui: React.ReactElement) {
  const value = {
    currentTenant: { id: tenantId, name: tenantId } as TenantNode,
    tenantContext: null,
    loading: false,
    error: null,
    switchTenant: vi.fn(),
    apiCall,
    messages: {},
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  } as unknown as StratumContextValue;
  return (
    <StrictMode>
      <StratumContext.Provider value={value}>{ui}</StratumContext.Provider>
    </StrictMode>
  );
}

describe("WebhookEditor create", () => {
  async function renderEditor() {
    const apiCall = vi.fn<ApiCall>(async () => []);
    const view = render(withTenant(TENANT_A, apiCall, <WebhookEditor />));
    await waitFor(() => expect(view.getByLabelText("Webhook URL")).toBeInTheDocument());
    fireEvent.change(view.getByLabelText("Webhook URL"), { target: { value: "https://example.com/hook" } });
    const postedBody = async () => {
      await waitFor(() => expect(apiCall.mock.calls.some(([, o]) => o?.method === "POST")).toBe(true));
      const [, options] = apiCall.mock.calls.find(([, o]) => o?.method === "POST")!;
      return JSON.parse(options!.body as string) as Record<string, unknown>;
    };
    return { ...view, postedBody };
  }

  it("sends a body that the control plane accepts, with the entered secret", async () => {
    const { getByLabelText, getByRole, postedBody } = await renderEditor();
    fireEvent.change(getByLabelText("Webhook secret"), { target: { value: SHORTEST_SECRET } });
    fireEvent.click(getByRole("button", { name: "Add Webhook" }));

    const body = await postedBody();
    expect(CreateWebhookInputSchema.safeParse(body).error).toBeUndefined();
    expect(body).toMatchObject({ tenant_id: TENANT_A, secret: SHORTEST_SECRET });
  });

  it("generates a secret that the user can read before it is sent", async () => {
    const { getByLabelText, getByRole, getByText, postedBody } = await renderEditor();
    fireEvent.click(getByRole("button", { name: "Generate secret" }));
    const secret = (getByLabelText("Webhook secret") as HTMLInputElement).value;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(getByText(/Copy this secret now/)).toBeInTheDocument();
    fireEvent.click(getByRole("button", { name: "Add Webhook" }));

    const body = await postedBody();
    expect(CreateWebhookInputSchema.safeParse(body).error).toBeUndefined();
    expect(body.secret).toBe(secret);
  });

  it("does not send a secret that is too short", async () => {
    const { getByLabelText, getByRole } = await renderEditor();
    fireEvent.change(getByLabelText("Webhook secret"), { target: { value: "too short" } });
    expect(getByRole("button", { name: "Add Webhook" })).toBeDisabled();
  });
});

describe("useWebhooks after a tenant change", () => {
  let hook: ReturnType<typeof useWebhooks>;
  function Probe() {
    hook = useWebhooks();
    return null;
  }

  it("does not load the webhooks of the previous tenant when a create ends late", async () => {
    let endCreate = () => {};
    const apiCall = vi.fn<ApiCall>((path, options) =>
      options?.method === "POST"
        ? new Promise((resolve) => (endCreate = () => resolve({})))
        : Promise.resolve([{ id: `webhook of ${path.split("=")[1]}` }]),
    );
    const { rerender } = render(withTenant(TENANT_A, apiCall, <Probe />));
    await waitFor(() => expect(hook.webhooks).toHaveLength(1));

    let created: Promise<void>;
    act(() => {
      created = hook.createWebhook("https://example.com/hook", ["tenant.created"], SHORTEST_SECRET);
    });
    rerender(withTenant(TENANT_B, apiCall, <Probe />));
    await act(async () => {
      endCreate();
      await created;
    });

    expect(hook.webhooks).toEqual([{ id: `webhook of ${TENANT_B}` }]);
    expect(hook.loading).toBe(false);
  });
});
