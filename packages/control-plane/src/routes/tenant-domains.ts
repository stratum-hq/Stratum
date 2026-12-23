import { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ErrorCode, getAncestorIds, type TenantNode } from "@stratum-hq/core";
import { Stratum } from "@stratum-hq/lib";
import { buildAuditContext } from "./audit-logs.js";
import { declareTenantScope, fromParamId, isOperator } from "../middleware/tenant-scope.js";
import { declareRequiredScope } from "../middleware/authorize.js";

const AddDomainBodySchema = z.object({ domain: z.string() });

const ByHostQuerySchema = z.object({
  host: z.string(),
  base_domain: z
    .union([z.string(), z.array(z.string())])
    .default([])
    .transform((value) => [value].flat()),
});

/** True when the key of the caller reaches `tenant`: a global key, or a key of the tenant or of an ancestor. */
function isInKeyScope(request: FastifyRequest, tenant: TenantNode): boolean {
  if (isOperator(request)) return true;
  const scope = request.apiKey?.tenant_id;
  if (!scope) return false;
  return tenant.id === scope || getAncestorIds(tenant.ancestry_path).includes(scope);
}

export function createTenantDomainRoutes(stratum: Stratum) {
  return async function tenantDomainRoutes(app: FastifyInstance): Promise<void> {
    declareTenantScope(app, fromParamId);
    declareRequiredScope(app, { read: "read", write: "write" });

    // GET /api/v1/tenants/by-host: Find the tenant of a request host.
    // The path has no tenant id, so the handler checks the tenant scope. It does not use
    // assertTenantInScope, because that function refuses a suspended tenant.
    app.get("/by-host", { config: { tenantScope: "global" } }, async (request, reply) => {
      const { host, base_domain } = ByHostQuerySchema.parse(request.query);
      const tenant = await stratum.resolveTenantByHost(host, { baseDomains: base_domain });
      // One answer for an unknown host and for a tenant outside the scope of the key,
      // so that a caller cannot learn which hosts other tenants use.
      if (!tenant || !isInKeyScope(request, tenant)) {
        reply.status(404).send({
          error: { code: ErrorCode.TENANT_NOT_FOUND, message: "Tenant not found for this host" },
        });
        return;
      }
      reply.status(200).send(tenant);
    });

    // GET /api/v1/tenants/:id/domains: List the custom domains
    app.get<{ Params: { id: string } }>("/:id/domains", async (request, reply) => {
      reply.status(200).send(await stratum.listTenantDomains(request.params.id));
    });

    // POST /api/v1/tenants/:id/domains: Add an unverified custom domain
    app.post<{ Params: { id: string } }>("/:id/domains", async (request, reply) => {
      const { domain } = AddDomainBodySchema.parse(request.body);
      const added = await stratum.addTenantDomain(request.params.id, domain, buildAuditContext(request));
      reply.status(201).send(added);
    });

    // POST /api/v1/tenants/:id/domains/:domain/verify: Set a custom domain to verified.
    // The owner of the application checks the ownership of the domain, not the tenant.
    app.post<{ Params: { id: string; domain: string } }>(
      "/:id/domains/:domain/verify",
      { config: { requiredScope: "operator" } },
      async (request, reply) => {
        const { id, domain } = request.params;
        reply.status(200).send(await stratum.verifyTenantDomain(id, domain, buildAuditContext(request)));
      },
    );

    // DELETE /api/v1/tenants/:id/domains/:domain: Remove a custom domain
    app.delete<{ Params: { id: string; domain: string } }>("/:id/domains/:domain", async (request, reply) => {
      const { id, domain } = request.params;
      await stratum.removeTenantDomain(id, domain, buildAuditContext(request));
      reply.status(204).send();
    });
  };
}
