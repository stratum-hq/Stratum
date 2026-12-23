import crypto from "node:crypto";
import Fastify, { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import helmet from "@fastify/helmet";
import { warnUnsupportedNode } from "@stratum-hq/core";
import { Stratum } from "@stratum-hq/lib";
import { registerOpenApi } from "./openapi.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { registerUuidPathParams, rejectInvalidPathParams, rejectInvalidQueryTenantIds } from "./middleware/path-params.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { createAuthorizeMiddleware } from "./middleware/authorize.js";
import { createTenantScopeEnforcer } from "./middleware/tenant-scope.js";
import { createPerKeyRateLimitMiddleware } from "./middleware/per-key-rate-limit.js";
import { createIpRateLimitExemption } from "./middleware/ip-rate-limit.js";
import { createRedisRateLimiter } from "./middleware/rate-limit-redis.js";
import { createRedisClient, checkRedisHealth } from "./redis.js";
import { healthRoutes } from "./routes/health.js";
import { createTenantRoutes } from "./routes/tenants.js";
import { createTenantDomainRoutes } from "./routes/tenant-domains.js";
import { createConfigRoutes } from "./routes/config.js";
import { createPermissionRoutes } from "./routes/permissions.js";
import { createApiKeyRoutes } from "./routes/api-keys.js";
import { createWebhookRoutes } from "./routes/webhooks.js";
import { createAuditLogRoutes } from "./routes/audit-logs.js";
import { createConsentRoutes } from "./routes/consent.js";
import { createMaintenanceRoutes } from "./routes/maintenance.js";
import { createRegionRoutes } from "./routes/regions.js";
import { createRoleRoutes } from "./routes/roles.js";
import { createConfigDiffRoutes } from "./routes/config-diff.js";
import { createAbacRoutes } from "./routes/abac.js";
import { registerTelemetryHooks } from "./middleware/telemetry.js";
import { config } from "./config.js";
import { getAdminPool, getPool } from "./db/connection.js";

warnUnsupportedNode();

/** How often the server looks for webhook deliveries that are due. */
const WEBHOOK_DELIVERY_INTERVAL_MS = 30_000;

/** Parse a duration string like "1 minute" into milliseconds. */
function parseWindowForApp(window: string): number {
  const match = window.match(/^(\d+)\s*(second|minute|hour|day)s?$/i);
  if (!match) return 60_000;
  const value = parseInt(match[1], 10);
  switch (match[2].toLowerCase()) {
    case "second": return value * 1_000;
    case "minute": return value * 60_000;
    case "hour":   return value * 3_600_000;
    case "day":    return value * 86_400_000;
    default:       return 60_000;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.nodeEnv === "production" ? "info" : "debug",
      redact: ["req.headers.authorization", "req.headers['x-api-key']"],
    },
    genReqId: () => crypto.randomUUID(),
    trustProxy: config.trustProxy,
    // The router refuses a path parameter above 100 characters by default. A domain
    // name has up to 253 characters, and a caller can add one final dot.
    routerOptions: { maxParamLength: 254 },
  });

  // With DATABASE_ADMIN_URL the library runs on the admin login, as the
  // control role of migration 032, and sets no app.bypass_rls. Without it,
  // everything runs on DATABASE_URL as in earlier releases.
  const adminPool = getAdminPool();
  const stratum = new Stratum({
    pool: getPool(),
    adminPool,
    controlRole: config.controlRole,
    allowLegacyKeyHashes: config.allowLegacyKeyHashes,
    keyPrefix: config.nodeEnv === "production" ? "sk_live_" : "sk_test_",
  });
  // Checks the logins against the role model and logs each problem: both
  // logins with DATABASE_ADMIN_URL, else whether the DATABASE_URL login is a
  // member of the control role. Migrations run separately (db/migrate.ts).
  if (adminPool) {
    await stratum.initialize();
  } else {
    // As before 1.8, the server starts without the admin login even when
    // the check cannot read the database yet.
    await stratum.initialize().catch((err: unknown) => {
      app.log.warn(`Could not check the database role model: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https://fastify.dev"],
      },
    },
  });
  await app.register(cors, {
    origin: config.allowedOrigins,
    credentials: true,
  });
  const ipExemption = createIpRateLimitExemption();
  await app.register(rateLimit, {
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindow,
    allowList: ipExemption.isExempt,
  });

  // OpenTelemetry request tracing (no-op if @opentelemetry/api is absent)
  registerTelemetryHooks(app);

  await registerOpenApi(app);
  app.addHook("preHandler", createAuthMiddleware(stratum));
  app.addHook("preHandler", createAuthorizeMiddleware());
  // A path id or a query-string tenant id that is not a UUID gets 400, after
  // authentication and before any lookup by that id.
  registerUuidPathParams(app);
  app.addHook("preHandler", rejectInvalidPathParams);
  app.addHook("preHandler", rejectInvalidQueryTenantIds);
  // Default-deny: a route that declares no tenant scope is refused.
  app.addHook("preHandler", createTenantScopeEnforcer(stratum));

  // Use Redis-backed rate limiting when REDIS_URL is configured, otherwise in-memory
  const redisClient = createRedisClient();
  if (redisClient) {
    const windowMs = parseWindowForApp(config.rateLimitWindow);
    app.addHook(
      "preHandler",
      createRedisRateLimiter(redisClient, {
        maxRequests: config.rateLimitMax,
        windowMs,
      }),
    );
    app.log.info("Per-key rate limiting: Redis-backed (REDIS_URL configured)");
  } else {
    app.addHook("preHandler", createPerKeyRateLimitMiddleware());
    app.log.info("Per-key rate limiting: in-memory (no REDIS_URL)");
  }
  ipExemption.register(app);

  app.setErrorHandler(errorHandler);
  // The rate-limit plugin covers declared routes only. preValidation runs before
  // the auth hook, so an unknown path cannot reach the database past the limit.
  app.setNotFoundHandler({ preValidation: app.rateLimit() }, notFoundHandler);

  await app.register(healthRoutes(checkRedisHealth));
  await app.register(createTenantRoutes(stratum), { prefix: "/api/v1/tenants" });
  await app.register(createTenantDomainRoutes(stratum), { prefix: "/api/v1/tenants" });
  await app.register(createConfigRoutes(stratum), { prefix: "/api/v1/tenants/:id/config" });
  await app.register(createPermissionRoutes(stratum), { prefix: "/api/v1/tenants/:id/permissions" });
  await app.register(createApiKeyRoutes(stratum), { prefix: "/api/v1/api-keys" });
  await app.register(createWebhookRoutes(stratum), { prefix: "/api/v1/webhooks" });
  await app.register(createAuditLogRoutes(stratum), { prefix: "/api/v1/audit-logs" });
  await app.register(createConsentRoutes(stratum), { prefix: "/api/v1/tenants/:tenantId/consent" });
  await app.register(createRegionRoutes(stratum), { prefix: "/api/v1/regions" });
  await app.register(createRoleRoutes(stratum), { prefix: "/api/v1/roles" });
  await app.register(createMaintenanceRoutes(stratum), { prefix: "/api/v1/maintenance" });
  await app.register(createConfigDiffRoutes(stratum), { prefix: "/api/v1/config" });
  await app.register(createAbacRoutes(stratum), { prefix: "/api/v1/tenants/:tenantId/abac-policies" });

  // Picks up webhook deliveries that another or an earlier process left due.
  const deliverDue = () => {
    stratum.processWebhookDeliveries().catch((err: unknown) => {
      app.log.warn(`Webhook delivery pass failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  let deliveryTimer: NodeJS.Timeout | undefined;
  app.addHook("onListen", async () => {
    deliverDue();
    deliveryTimer = setInterval(deliverDue, WEBHOOK_DELIVERY_INTERVAL_MS);
    deliveryTimer.unref();
  });
  app.addHook("onClose", async () => clearInterval(deliveryTimer));

  return app;
}
