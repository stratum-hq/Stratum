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
  // A URL parser reads a host with a decimal or hexadecimal last label as an
  // IPv4 address (https://url.spec.whatwg.org/#ends-in-a-number-checker).
  .refine((domain) => !/\.(?:\d+|0x[0-9a-f]*)$/.test(domain), "an IP address is not a domain name");

export interface TenantDomain {
  id: string;
  tenant_id: string;
  domain: string;
  /** Null while the domain is unverified. */
  verified_at: string | null;
  created_at: string;
}
