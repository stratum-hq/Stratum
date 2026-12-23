import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { isPublicPath } from "./auth.js";

const MAX_CREDENTIALS = 5000;

/** A digest of the credential that the auth middleware would check, if any. */
function credentialDigest(request: FastifyRequest): string | undefined {
  const credential = request.headers["x-api-key"] || request.headers.authorization;
  if (typeof credential !== "string") return undefined;
  return crypto.createHash("sha256").update(credential).digest("base64");
}

/**
 * The IP rate limit runs before authentication, so it cannot read the limit of
 * a key. This remembers the credentials of requests that passed authentication
 * and their own per-key limit. The IP limit skips them, and the per-key limit
 * alone applies. A credential is forgotten when a request with it is refused
 * before that point, so revoked keys and keys over their limit count against
 * the IP limit again.
 */
export function createIpRateLimitExemption() {
  const accepted = new Set<string>();
  const passed = new WeakSet<FastifyRequest>();

  return {
    /** The allowList of the IP rate limit. */
    isExempt(request: FastifyRequest): boolean {
      if (isPublicPath(request.url)) return false;
      const digest = credentialDigest(request);
      return digest !== undefined && accepted.has(digest);
    },

    /** Call after the hook of the per-key limiter is added. */
    register(app: FastifyInstance): void {
      app.addHook("preHandler", async (request) => {
        const digest = credentialDigest(request);
        if (!request.apiKey || digest === undefined) return;
        passed.add(request);
        // Delete first, so the set stays ordered by last use.
        accepted.delete(digest);
        accepted.add(digest);
        if (accepted.size > MAX_CREDENTIALS) accepted.delete(accepted.values().next().value!);
      });
      app.addHook("onResponse", async (request) => {
        if (passed.has(request) || isPublicPath(request.url)) return;
        const digest = credentialDigest(request);
        if (digest !== undefined) accepted.delete(digest);
      });
    },
  };
}
