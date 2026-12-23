import type { StratumClient } from "../client.js";
import type { TenantResolver } from "./custom.js";

export interface HostResolverOptions {
  /** Domains whose subdomains are tenant slugs. */
  baseDomains?: string[];
  /** Return the host of the request. The default is the `Host` header. */
  getHost?: (req: unknown) => string | undefined;
}

function hostHeader(req: unknown): string | undefined {
  return (req as { headers?: { host?: string } }).headers?.host;
}

/**
 * Return a resolver that gives the ID of the tenant of the request host, or null. A host
 * selects a tenant. It does not authenticate a user.
 *
 * The resolver reads the `Host` header only. It never reads `X-Forwarded-Host`, because a
 * client can set that header. Behind a proxy that changes `Host`, give `getHost`.
 *
 * @param client - The client that asks the control plane. It does not cache the answer.
 * @param options - `baseDomains` and `getHost`.
 * @returns A resolver that rejects when `getHost` throws or the control plane call fails.
 * A failure is never reported as an unknown host. For a failed call, the error is a plain
 * `Error` without an HTTP status, and its `cause` is the error of the client. The fault is
 * in the server, so a framework must not answer the request with 400, 401 or 403.
 */
export function hostResolver(client: StratumClient, options: HostResolverOptions = {}): TenantResolver {
  const { baseDomains, getHost = hostHeader } = options;
  return {
    async resolve(req: unknown): Promise<string | null> {
      const host = getHost(req);
      if (!host) return null;
      try {
        const tenant = await client.resolveTenantByHost(host, { baseDomains });
        return tenant?.id ?? null;
      } catch (err) {
        // The message is constant, because an error handler can send it to the end user.
        throw new Error("[stratum] hostResolver: the control plane call failed", { cause: err });
      }
    },
  };
}
