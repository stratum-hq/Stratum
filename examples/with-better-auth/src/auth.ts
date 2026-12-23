import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { TenantAlreadyExistsError } from "@stratum-hq/lib";
import { pool, stratum } from "./stratum.js";

const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) {
  throw new Error("BETTER_AUTH_SECRET is required: Better Auth signs the session cookie with it.");
}

export const auth = betterAuth({
  secret,
  database: pool,
  emailAndPassword: { enabled: true },
  plugins: [
    organization({
      schema: {
        organization: {
          additionalFields: {
            // input: false removes the field from the create and update requests,
            // so only the server writes it.
            tenantId: { type: "string", required: false, unique: true, input: false },
          },
        },
      },
      organizationHooks: {
        afterCreateOrganization: async ({ organization }) => {
          // The organization exists at this point. A failure here must not fail
          // the request, because the next request of a member tries again.
          try {
            await ensureTenant(organization.id);
          } catch (err) {
            console.error(`No tenant yet for organization ${organization.id}`, err);
          }
        },
      },
    }),
  ],
});

/**
 * Return the tenant ID of an organization, and create the tenant when the
 * organization has none. A second call never creates a second tenant.
 *
 * @param organizationId - The ID of an existing Better Auth organization.
 * @returns The ID of the Stratum tenant.
 * @throws Error - The organization does not exist, or another owner has the slug.
 */
export async function ensureTenant(organizationId: string): Promise<string> {
  const { adapter } = await auth.$context;
  const where = [{ field: "id", value: organizationId }];
  const found = await adapter.findOne<{ name: string; tenantId?: string | null }>({
    model: "organization",
    where,
  });
  if (!found) throw new Error(`Organization not found: ${organizationId}`);
  if (found.tenantId) return found.tenantId;

  // The slug comes from the organization ID, so each try uses the same slug and
  // the unique slug of Stratum stops a second tenant.
  const slug = `org_${createHash("sha256").update(organizationId).digest("hex").slice(0, 32)}`;
  const tenant = await stratum
    .createOrganization({
      name: found.name,
      slug,
      metadata: { betterAuthOrganizationId: organizationId },
    })
    .catch((err: unknown) => {
      if (!(err instanceof TenantAlreadyExistsError)) throw err;
      // An earlier try created the tenant and did not store its ID.
      return stratum.getTenantBySlug(slug);
    });
  if (tenant.metadata.betterAuthOrganizationId !== organizationId) {
    throw new Error(`Tenant ${slug} does not belong to organization ${organizationId}`);
  }

  await adapter.update({ model: "organization", where, update: { tenantId: tenant.id } });
  return tenant.id;
}
