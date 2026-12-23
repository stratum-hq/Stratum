import { z } from "zod";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/**
 * A custom domain in its stored form: lower case and without a final dot.
 * The syntax of a label is that of RFC 1123 section 2.1.
 */
export const TenantDomainNameSchema = z
  .string()
  .max(253)
  .regex(new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`), "not a domain name with at least two labels")
  // An IPv4 address has only digits in its last label. No domain name does.
  .refine((domain) => !/\.\d+$/.test(domain), "an IP address is not a domain name");

export interface TenantDomain {
  id: string;
  tenant_id: string;
  domain: string;
  /** Null while the domain is unverified. */
  verified_at: string | null;
  created_at: string;
}
