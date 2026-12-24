import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";

/**
 * The IP limit (RATE_LIMIT_MAX) and the per-key limits together, on the real
 * app. Keys are validated by a stub.
 */
const keys = vi.hoisted(() => new Map<string, { key_id: string; rate_limit_max: number | null }>());
const seenIps = vi.hoisted(() => [] as (string | undefined)[]);
const validateApiKey = vi.hoisted(() =>
  vi.fn(async (key: string) => {
    const found = keys.get(key);
    return found ? { ...found, tenant_id: null, scopes: ["read", "write", "admin"], rate_limit_window: null } : null;
  }),
);
vi.mock("@stratum-hq/lib", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stratum-hq/lib")>()),
  Stratum: class {
    initialize = async () => {};
    validateApiKey = validateApiKey;
    listRegions = async () => [];
    createRegion = async (_input: unknown, audit: { source_ip?: string }) => {
      seenIps.push(audit.source_ip);
      return {};
    };
  },
}));
vi.mock("../db/connection.js", () => ({
  getPool: () => ({ query: async () => ({ rows: [] }) }),
  getAdminPool: () => ({ query: async () => ({ rows: [] }) }),
}));

const IP_MAX = 5;
let app: FastifyInstance;

async function start(env: Record<string, string> = {}): Promise<void> {
  for (const [k, v] of Object.entries({ RATE_LIMIT_MAX: String(IP_MAX), REDIS_URL: "", ...env })) vi.stubEnv(k, v);
  vi.resetModules();
  const { buildApp } = await import("../app.js");
  app = await buildApp();
  app.log.level = "silent";
}

/** The status codes of `count` requests, one after the other. */
async function statuses(count: number, headers: Record<string, string>, url = "/api/v1/regions"): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < count; i++) codes.push((await app.inject({ method: "GET", url, headers })).statusCode);
  return codes;
}

const times = (n: number, code: number) => Array<number>(n).fill(code);

beforeEach(() => {
  keys.clear();
  keys.set("big", { key_id: "big-id", rate_limit_max: 12 });
  keys.set("default", { key_id: "default-id", rate_limit_max: null });
  seenIps.length = 0;
  validateApiKey.mockClear();
});

afterEach(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

describe("IP and per-key rate limits", () => {
  it("gives a key its own higher limit from one IP address", async () => {
    await start();
    expect(await statuses(13, { "x-api-key": "big" })).toEqual([...times(12, 200), 429]);
  });

  it("does not let a busy key use up the IP limit of another key", async () => {
    await start();
    await statuses(12, { "x-api-key": "big" });
    expect(await statuses(IP_MAX, { "x-api-key": "default" })).toEqual(times(IP_MAX, 200));
  });

  it("limits requests without a valid key by IP address, before the key lookup", async () => {
    await start();
    expect(await statuses(IP_MAX + 2, { "x-api-key": "wrong" })).toEqual([...times(IP_MAX, 401), 429, 429]);
    expect(validateApiKey).toHaveBeenCalledTimes(IP_MAX);
  });

  it("stops looking up a key that keeps sending over its own limit", async () => {
    await start();
    await statuses(40, { "x-api-key": "big" });
    expect(validateApiKey.mock.calls.length).toBeLessThanOrEqual(12 + IP_MAX);
  });

  it("limits a key by IP address again once it is revoked", async () => {
    await start();
    await statuses(2, { "x-api-key": "big" });
    keys.delete("big");
    const codes = await statuses(IP_MAX + 2, { "x-api-key": "big" });
    expect(codes[0]).toBe(401);
    expect(codes.at(-1)).toBe(429);
  });

  it("limits a route that checks no key by IP address, also for a caller with a valid key", async () => {
    await start();
    await statuses(1, { "x-api-key": "big" });
    const codes = await statuses(IP_MAX, { "x-api-key": "big" }, "/api/v1/health");
    expect(codes.at(-1)).toBe(429);
  });
});

describe("TRUST_PROXY", () => {
  const from = (ip: string) => ({ "x-api-key": "wrong", "x-forwarded-for": ip });

  async function auditedIp(): Promise<string | undefined> {
    await app.inject({
      method: "POST",
      url: "/api/v1/regions",
      headers: { "x-api-key": "big", "x-forwarded-for": "198.51.100.9, 203.0.113.1" },
      payload: { display_name: "EU", slug: "eu" },
    });
    return seenIps[0];
  }

  it("is off by default: every client shares the proxy's address", async () => {
    await start();
    await statuses(IP_MAX, from("203.0.113.1"));
    expect(await statuses(1, from("203.0.113.2"))).toEqual([429]);
  });

  it("records the proxy's address by default", async () => {
    await start();
    expect(await auditedIp()).toBe("127.0.0.1");
  });

  it.each([["loopback", "203.0.113.1"], ["10.0.0.0/8, 127.0.0.1", "203.0.113.1"], ["true", "198.51.100.9"]])(
    "%s uses the client address of X-Forwarded-For",
    async (value, expected) => {
      await start({ TRUST_PROXY: value });
      expect(await auditedIp()).toBe(expected);
      await statuses(IP_MAX, from("203.0.113.1"));
      expect(await statuses(1, from("203.0.113.1"))).toEqual([429]);
      expect(await statuses(1, from("203.0.113.2"))).toEqual([401]);
    },
  );

  it.each(["yes", "1", "proxy.internal"])("refuses to start with %s", async (value) => {
    await expect(start({ TRUST_PROXY: value })).rejects.toThrow(/TRUST_PROXY must be/);
  });
});
