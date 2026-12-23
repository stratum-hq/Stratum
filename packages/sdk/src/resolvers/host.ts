import { DEFAULT_CACHE_TTL_MS } from "@stratum-hq/core";
import { LRUCache } from "../cache.js";
import type { StratumClient } from "../client.js";
import type { TenantResolver } from "./custom.js";

export interface HostResolverOptions {
  /** Domains whose subdomains are tenant slugs. */
  baseDomains?: string[];
  /** Return the host of the request. The default is the `Host` header. */
  getHost?: (req: unknown) => string | undefined;
  /**
   * The cache of the answers. `ttlMs` is the time for a known host, and `maxSize` is the
   * number of known hosts and of unknown hosts. An unknown host stays for 5 seconds, or
   * for half of `ttlMs` if that is shorter. `enabled: false` turns the cache off.
   *
   * The default `ttlMs` is 60000, or the context cache time of the client if that is
   * shorter. A client without a context cache gives 0, so there is then no cache until you
   * set `ttlMs`.
   */
  cache?: { enabled?: boolean; ttlMs?: number; maxSize?: number };
}

const UNKNOWN_HOST_TTL_MS = 5_000;
// The longest host name (253), a final dot, and a port (":65535").
const MAX_CACHED_HOST_LENGTH = 260;

function hostHeader(req: unknown): string | undefined {
  return (req as { headers?: { host?: string } }).headers?.host;
}

/**
 * Return the part of the cache key for `host`. These are the changes that the server makes
 * before it reads a host (`parseHost` in `@stratum-hq/lib`), so two hosts with one result
 * have one answer. Do not add a change that the server does not make. For example,
 * `toLowerCase()` also changes some non-ASCII letters to ASCII letters.
 */
function normalizeHost(host: string): string {
  return host
    .replace(/:\d*$/, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/\.$/, "");
}

/** Return a lookup that keeps the answers of the control plane for the time that `options` gives. */
function cachedLookup(client: StratumClient, options: HostResolverOptions) {
  const { baseDomains, cache = {} } = options;
  const find = async (host: string): Promise<string | null> =>
    (await client.resolveTenantByHost(host, { baseDomains }))?.id ?? null;

  const clientTtlMs = client.contextCacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const ttlMs = cache.ttlMs ?? Math.min(DEFAULT_CACHE_TTL_MS, clientTtlMs);
  const maxSize = cache.maxSize ?? 100;
  // The negated comparisons also turn the cache off for NaN, which would never expire or evict.
  if (cache.enabled === false || !(ttlMs > 0) || !(maxSize >= 1)) return find;

  // Two caches, so that many unknown hosts cannot remove the known hosts.
  const known = new LRUCache<string, string>({ ttlMs, maxSize });
  const unknown = new LRUCache<string, true>({ ttlMs: Math.min(UNKNOWN_HOST_TTL_MS, ttlMs / 2), maxSize });
  const pending = new Map<string, Promise<string | null>>();

  return (host: string): Promise<string | null> => {
    if (typeof host !== "string" || host.length > MAX_CACHED_HOST_LENGTH) return find(host);
    // JSON keeps the parts apart, so two different inputs cannot give one key.
    const key = JSON.stringify([normalizeHost(host), baseDomains ?? []]);
    const cached = known.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    if (unknown.get(key)) return Promise.resolve(null);

    let call = pending.get(key);
    if (!call) {
      call = find(host)
        .then((id) => {
          if (id === null) unknown.set(key, true);
          else known.set(key, id);
          return id;
        })
        .finally(() => pending.delete(key));
      pending.set(key, call);
    }
    return call;
  };
}

/**
 * Return a resolver that gives the ID of the tenant of the request host, or null. A host
 * selects a tenant. It does not authenticate a user.
 *
 * The resolver reads the `Host` header only. It never reads `X-Forwarded-Host`, because a
 * client can set that header. Behind a proxy that changes `Host`, give `getHost`.
 *
 * Each resolver has its own cache of the answers. Requests for one host at the same time
 * share one call. A removed or moved domain can select its old tenant until the entry
 * expires. The resolver never keeps a failed call.
 *
 * @param client - The client that asks the control plane.
 * @param options - `baseDomains`, `getHost` and `cache`.
 * @returns A resolver that rejects when `getHost` throws or the control plane call fails.
 * A failure is never reported as an unknown host. For a failed call, the error is a plain
 * `Error` without an HTTP status, and its `cause` is the error of the client. The fault is
 * in the server, so a framework must not answer the request with 400, 401 or 403.
 */
export function hostResolver(client: StratumClient, options: HostResolverOptions = {}): TenantResolver {
  const { getHost = hostHeader } = options;
  const lookup = cachedLookup(client, options);
  return {
    async resolve(req: unknown): Promise<string | null> {
      const host = getHost(req);
      if (!host) return null;
      try {
        return await lookup(host);
      } catch (err) {
        // The message is constant, because an error handler can send it to the end user.
        throw new Error("[stratum] hostResolver: the control plane call failed", { cause: err });
      }
    },
  };
}
