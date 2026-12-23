import React from "react";
import { renderToString } from "react-dom/server";
import { render, cleanup, act, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StratumProvider, useStratum, type StratumContextValue } from "../provider.js";
import { useConfig } from "../hooks/use-config.js";
import { usePermissions } from "../hooks/use-permissions.js";
import { useWebhooks } from "../hooks/use-webhooks.js";
import { useAuditLogs } from "../hooks/use-audit-logs.js";
import { useConfigCascade } from "../hooks/use-config-cascade.js";
import { ConfigEditor } from "../components/ConfigEditor.js";
import { AuditLogViewer } from "../components/AuditLogViewer.js";
import { TenantThemeProvider } from "../components/TenantThemeProvider.js";

/** The hooks must never show, or write, one tenant's data as another's. */

let ctx: StratumContextValue;
/** Requests for tenant "a" that wait until the test releases them. */
let held: (() => void)[] = [];
let holdA = false;

function body(url: URL): unknown {
  const tenant = url.searchParams.get("tenant_id") ?? url.pathname.split("/")[4];
  const id = `from-${tenant}`;
  if (url.pathname.endsWith("/config")) {
    return { secret: { value: id, source_tenant_id: tenant, inherited: false, locked: false } };
  }
  if (url.pathname.endsWith("/permissions")) return { [id]: { key: id, source_tenant_id: tenant } };
  if (url.pathname.endsWith("/webhooks")) return [{ id, url: id, events: [] }];
  if (url.pathname.endsWith("/audit-logs")) return [{ id, action: id, actor_id: "key-123", actor_type: "api_key", created_at: "2026-01-01T00:00:00Z" }];
  if (/ancestors$|descendants$/.test(url.pathname)) return [];
  return { id: tenant, name: tenant, slug: tenant, ancestry_path: "/", depth: 0 };
}

beforeEach(() => {
  held = [];
  holdA = false;
  vi.stubGlobal("fetch", vi.fn((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const respond = () => new Response(JSON.stringify(body(url)), { status: 200 });
    // The provider loads config and permissions with a signal. Only what the
    // hooks load is held.
    const provider = init?.signal && /tenants\/a\/(config|permissions)$/.test(input);
    if (holdA && !provider && /tenants\/a\/|tenant_id=a/.test(input)) {
      return new Promise<Response>((resolve) => held.push(() => resolve(respond())));
    }
    return Promise.resolve(respond());
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Capture() {
  ctx = useStratum();
  return null;
}

function mount(children: React.ReactNode) {
  render(
    <StratumProvider controlPlaneUrl="http://cp.example">
      <Capture />
      {children}
    </StratumProvider>,
  );
}

const select = (id: string) => act(async () => { await ctx.switchTenant(id); });

const HOOKS: [string, () => unknown][] = [
  ["useConfig", () => useConfig().config],
  ["usePermissions", () => usePermissions().permissions],
  ["useWebhooks", () => useWebhooks().webhooks],
  ["useAuditLogs", () => useAuditLogs().entries],
  ["useConfigCascade", () => useConfigCascade().data],
];

describe.each(HOOKS)("%s after a tenant change", (_name, useData) => {
  function Show() {
    return <pre data-testid="data">{JSON.stringify(useData())}</pre>;
  }
  const shown = () => screen.getByTestId("data").textContent;

  it("shows no data of the previous tenant, also when its response arrives last", async () => {
    mount(<Show />);
    holdA = true;
    await select("a");
    expect(held.length).toBeGreaterThan(0);
    await select("b");
    await waitFor(() => expect(shown()).toContain("from-b"));
    await act(async () => held.splice(0).forEach((release) => release()));
    expect(shown()).toContain("from-b");
    expect(shown()).not.toContain("from-a");

    // Back to a, whose requests now wait: the data of b is gone meanwhile.
    await select("a");
    expect(shown()).not.toContain("from-b");
    await act(async () => held.splice(0).forEach((release) => release()));
    holdA = false;
    await waitFor(() => expect(shown()).toContain("from-a"));
  });
});

it("closes an open config edit when the tenant changes", async () => {
  mount(<ConfigEditor />);
  await select("a");
  fireEvent.click(await screen.findByRole("button", { name: /edit/i }));
  expect(screen.getByDisplayValue(/from-a/)).toBeTruthy();
  await select("b");
  await screen.findByText(/from-b/);
  expect(screen.queryByDisplayValue(/from-a/)).toBeNull();
});

it("shows who made an audited change", async () => {
  mount(<AuditLogViewer />);
  await select("a");
  expect(await screen.findByText(/key-123/)).toBeTruthy();
  expect(screen.getByText("(api_key)")).toBeTruthy();
});

describe("TenantThemeProvider on the server", () => {
  const style = (branding: React.ComponentProps<typeof TenantThemeProvider>["branding"]) => {
    const html = renderToString(<TenantThemeProvider branding={branding}>x</TenantThemeProvider>);
    const element = document.createElement("div");
    element.innerHTML = html;
    return (element.firstElementChild as HTMLElement).getAttribute("style") ?? "";
  };

  it("ignores a primaryColor that adds declarations or loads a resource", () => {
    for (const primaryColor of ["red;position:fixed", "url(https://x.example/y)", "red/*", 'red"']) {
      expect(style({ primaryColor })).toBe("");
    }
    expect(style({ primaryColor: "rgb(0 85 170 / 50%)" })).toBe("--stratum-accent:rgb(0 85 170 / 50%)");
  });

  it("keeps logoUrl and companyName inside one CSS string", () => {
    expect(style({ companyName: 'A";position:fixed;x:"' })).toBe('--stratum-company-name:"A\\22 ;position:fixed;x:\\22 "');
    expect(style({ logoUrl: 'https://x.example/a.png")' })).toBe('--stratum-logo-url:url("https://x.example/a.png\\22 )")');
  });
});
