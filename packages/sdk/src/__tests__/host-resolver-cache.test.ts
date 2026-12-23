import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import express from "express";
import Fastify from "fastify";
import type { AddressInfo } from "node:net";
import type { TenantNode } from "@stratum-hq/core";
import { expressMiddleware } from "../middleware/express.js";
import { fastifyPlugin } from "../middleware/fastify.js";
import { hostResolver } from "../resolvers/host.js";
import type { HostResolverOptions } from "../resolvers/host.js";
import type { MiddlewareOptions } from "../types.js";
import { StratumClient } from "../client.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const DEFAULT_TTL = 60_000;
const UNKNOWN_TTL = 5_000;

/** A client whose control plane knows each host in `known` by the exact string that it receives. */
function makeClient(known: Record<string, string> = { "a.example.com": TENANT }) {
  const lookup = vi.fn(async (host: string, _options?: { baseDomains?: string[] }) => {
    const id = known[host];
    return id ? ({ id } as TenantNode) : null;
  });
  return { client: { resolveTenantByHost: lookup } as unknown as StratumClient, lookup };
}

function resolve(resolver: ReturnType<typeof hostResolver>, host: string) {
  return resolver.resolve({ headers: { host } });
}

beforeEach(() => {
  // Only Date is fake, so that real sockets and timers work.
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the cache of hostResolver", () => {
  it("keeps a known host for 60 seconds by default", async () => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client);
    await expect(resolve(resolver, "a.example.com")).resolves.toBe(TENANT);
    vi.advanceTimersByTime(DEFAULT_TTL);
    await expect(resolve(resolver, "a.example.com")).resolves.toBe(TENANT);
    expect(lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await resolve(resolver, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("keeps an unknown host for 5 seconds by default", async () => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client);
    await expect(resolve(resolver, "nobody.example.com")).resolves.toBeNull();
    vi.advanceTimersByTime(UNKNOWN_TTL);
    await expect(resolve(resolver, "nobody.example.com")).resolves.toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await resolve(resolver, "nobody.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("keeps an unknown host for a shorter time than a known host with a short ttlMs", async () => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client, { cache: { ttlMs: 1000 } });
    await resolve(resolver, "nobody.example.com");
    vi.advanceTimersByTime(501);
    await resolve(resolver, "nobody.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each<[string, HostResolverOptions["cache"]]>([
    ["enabled: false", { enabled: false }],
    ["ttlMs: 0", { ttlMs: 0 }],
    ["ttlMs: NaN", { ttlMs: Number.NaN }],
    ["maxSize: 0", { maxSize: 0 }],
    ["maxSize: NaN", { maxSize: Number.NaN }],
  ])("sends one lookup for each request with %s", async (_name, cache) => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client, { cache });
    await Promise.all([resolve(resolver, "a.example.com"), resolve(resolver, "a.example.com")]);
    await resolve(resolver, "a.example.com");
    await resolve(resolver, "nobody.example.com");
    await resolve(resolver, "nobody.example.com");
    expect(lookup).toHaveBeenCalledTimes(5);
  });

  it("does not grow above maxSize with many hosts", async () => {
    const known = Object.fromEntries([0, 1, 2, 3].map((i) => [`k${i}.example.com`, TENANT]));
    const { client, lookup } = makeClient(known);
    const resolver = hostResolver(client, { cache: { maxSize: 3 } });
    for (let i = 0; i < 4; i++) await resolve(resolver, `k${i}.example.com`);
    lookup.mockClear();
    // The three newest hosts are still there, and the oldest one is not.
    for (let i = 3; i >= 0; i--) await resolve(resolver, `k${i}.example.com`);
    expect(lookup.mock.calls.map((c) => c[0])).toEqual(["k0.example.com"]);
  });

  it("does not let unknown hosts remove a known host", async () => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client, { cache: { maxSize: 2 } });
    await resolve(resolver, "a.example.com");
    for (let i = 0; i < 20; i++) await resolve(resolver, `u${i}.example.com`);
    lookup.mockClear();
    await resolve(resolver, "a.example.com");
    expect(lookup).not.toHaveBeenCalled();
    await resolve(resolver, "u0.example.com");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each(["A.Example.COM", "a.example.com:8443", "a.example.com.", "A.EXAMPLE.COM.:443", "a.example.com:"])(
    "uses the entry of a.example.com for %s",
    async (variant) => {
      const { client, lookup } = makeClient();
      const resolver = hostResolver(client);
      await resolve(resolver, "a.example.com");
      await expect(resolve(resolver, variant)).resolves.toBe(TENANT);
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    "a.example.com.evil.com",
    "a.example.com..",
    "a.example.com:80.",
    "a.example.com:80:90",
    "a.example.com:http",
    "a.example.com\0",
    "a.example.com\0.evil.com",
    " a.example.com",
    "a.example.com ",
    "a.examplé.com",
    "a.exam\u0440le.com",
    "a.example.co\u{ff4d}",
    "a%2eexample.com",
    "a.example.com/",
    "a.example.com,a.example.com",
  ])("does not use the entry of a.example.com for %j", async (other) => {
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client);
    await resolve(resolver, "a.example.com");
    await expect(resolve(resolver, other)).resolves.toBeNull();
    expect(lookup).toHaveBeenLastCalledWith(other, { baseDomains: undefined });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("does not change a non-ASCII letter to an ASCII letter", async () => {
    // U+212A KELVIN SIGN becomes "k" with toLowerCase(), but not on the server.
    const { client } = makeClient({ "k.example.com": TENANT });
    const resolver = hostResolver(client);
    await resolve(resolver, "k.example.com");
    await expect(resolve(resolver, "\u212a.example.com")).resolves.toBeNull();
  });

  it("does not call the control plane for an empty host", async () => {
    const { client, lookup } = makeClient();
    await expect(resolve(hostResolver(client), "")).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not cache a host that is longer than a host name with a port can be", async () => {
    const longest = `${"a".repeat(253)}.:65535`;
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client);
    await resolve(resolver, longest);
    await resolve(resolver, longest);
    expect(lookup).toHaveBeenCalledTimes(1);
    const tooLong = `${longest}0`;
    await resolve(resolver, tooLong);
    await resolve(resolver, tooLong);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("keys the entry on the base domains", async () => {
    const baseDomains = ["example.com"];
    const { client, lookup } = makeClient();
    const resolver = hostResolver(client, { baseDomains });
    await resolve(resolver, "a.example.com");
    baseDomains.push("a.example.com");
    await resolve(resolver, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("does not share the cache between two resolvers", async () => {
    const { client, lookup } = makeClient();
    await resolve(hostResolver(client), "a.example.com");
    await resolve(hostResolver(client), "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("shares one call between requests for the same host at the same time", async () => {
    const { client, lookup } = makeClient();
    let answer!: (tenant: TenantNode) => void;
    lookup.mockImplementationOnce(() => new Promise<TenantNode>((r) => (answer = r)));
    const resolver = hostResolver(client);
    const requests = ["a.example.com", "A.example.com:80", "a.example.com."].map((h) => resolve(resolver, h));
    answer({ id: TENANT } as TenantNode);
    await expect(Promise.all(requests)).resolves.toEqual([TENANT, TENANT, TENANT]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("fails each waiting request and sends a new call for the next request", async () => {
    const { client, lookup } = makeClient();
    const cause = new TypeError("fetch failed");
    lookup.mockRejectedValueOnce(cause);
    const resolver = hostResolver(client);
    const results = await Promise.allSettled([resolve(resolver, "a.example.com"), resolve(resolver, "a.example.com")]);
    expect(results.map((r) => r.status === "rejected" && (r.reason as Error).cause)).toEqual([cause, cause]);
    await expect(resolve(resolver, "a.example.com")).resolves.toBe(TENANT);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each<[string, StratumClient["contextCacheTtlMs"], number]>([
    ["the client keeps a context for 2 seconds", 2000, 2000],
    ["the client keeps a context for 10 minutes", 600_000, DEFAULT_TTL],
  ])("has a default time that is not longer when %s", async (_name, contextTtl, expected) => {
    const { client, lookup } = makeClient();
    Object.assign(client, { contextCacheTtlMs: contextTtl });
    const resolver = hostResolver(client);
    await resolve(resolver, "a.example.com");
    vi.advanceTimersByTime(expected);
    await resolve(resolver, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await resolve(resolver, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the default", {}, DEFAULT_TTL],
    ["ttlMs", { ttlMs: 1234 }, 1234],
    ["a disabled cache", { enabled: false }, 0],
    ["ttlMs with a disabled cache", { enabled: false, ttlMs: 1234 }, 0],
  ])("reads the context cache time of a client with %s", (_name, cache, expected) => {
    const client = new StratumClient({ controlPlaneUrl: "http://127.0.0.1:1", apiKey: "k", cache });
    expect(client.contextCacheTtlMs).toBe(expected);
  });

  it("is off by default for a client without a context cache", async () => {
    const { client, lookup } = makeClient();
    Object.assign(client, { contextCacheTtlMs: 0 });
    const resolver = hostResolver(client);
    await resolve(resolver, "a.example.com");
    await resolve(resolver, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(2);
    const enabled = hostResolver(client, { cache: { ttlMs: 1000 } });
    await resolve(enabled, "a.example.com");
    await resolve(enabled, "a.example.com");
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});

type Start = (options: MiddlewareOptions, client: StratumClient) => Promise<{ port: number; close: () => unknown }>;

const startExpress: Start = async (options, client) => {
  const app = express();
  app.use(expressMiddleware(client, options));
  app.get("/", (_req, res) => {
    res.end();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { port: (server.address() as AddressInfo).port, close: () => server.close() };
};

const startFastify: Start = async (options, client) => {
  const app = Fastify();
  await app.register(fastifyPlugin, { client, ...options });
  app.get("/", async () => "");
  await app.listen({ port: 0, host: "127.0.0.1" });
  return { port: (app.server.address() as AddressInfo).port, close: () => app.close() };
};

describe.each([
  ["Express", startExpress],
  ["Fastify", startFastify],
])("the cache of hostResolver in %s", (_name, start) => {
  it("sends one lookup for 200 requests within the cache time, and a new one after it", async () => {
    const { client, lookup } = makeClient();
    client.resolveTenant = vi.fn(async (id: string) => ({ tenant_id: id })) as never;
    const server = await start({ tenantHeader: false, resolvers: [hostResolver(client)] }, client);
    const get = () =>
      new Promise<number>((done, reject) => {
        http
          .get({ host: "127.0.0.1", port: server.port, headers: { host: "a.example.com" }, agent: false }, (res) => {
            res.resume();
            res.on("end", () => done(res.statusCode ?? 0));
          })
          .on("error", reject);
      });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 20; i++) statuses.push(...(await Promise.all(Array.from({ length: 10 }, get))));
      expect(statuses).toEqual(Array(200).fill(200));
      expect(lookup).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(DEFAULT_TTL + 1);
      expect(await get()).toBe(200);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });
});
