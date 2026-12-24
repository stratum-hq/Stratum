/**
 * Decides whether a table's row-level security policies isolate its rows by
 * tenant, from the policy expressions PostgreSQL stores in pg_policies.
 *
 * PostgreSQL ORs permissive policies together, so a table is isolated only
 * when every permissive policy restricts rows to the current tenant, for
 * reads (USING) and for writes (WITH CHECK). A policy's name proves nothing.
 * Restrictive policies can only narrow access further, so they are not
 * required to filter, but they cannot stand in for a permissive policy.
 *
 * The expression rules live in `@stratum-hq/db-adapters`, and `createPolicy`
 * uses the same ones: the forms Stratum and its adapters generate, with the
 * operands in either order, with casts, inside an AND with other conditions,
 * and the subtree read in the USING clause of a SELECT policy. Anything else
 * is reported as not isolated with a reason, so an unusual but correct policy
 * is a false alarm, never a false all-clear. `createPolicy` is stricter in one
 * point: it also needs a policy named tenant_isolation to be permissive, for
 * all commands and for PUBLIC.
 *
 * A policy that reads app.bypass_rls or calls stratum_legacy_bypass() is
 * refused in any position, because 2.0 has no legacy path.
 *
 * A policy named stratum_control_plane that applies to exactly the control
 * role (default stratum_control) is skipped. Other policies for that role
 * must filter like any other.
 */
import { DEFAULT_CONTROL_ROLE, isControlPlanePolicy, permissivePolicyIssue } from "@stratum-hq/db-adapters";

export { DEFAULT_CONTROL_ROLE };

/** One row of pg_policies for a table. */
export interface PolicyRow {
  policyname: string;
  /** "PERMISSIVE" or "RESTRICTIVE". */
  permissive: string;
  /** "ALL", "SELECT", "INSERT", "UPDATE" or "DELETE". */
  cmd: string;
  qual: string | null;
  with_check: string | null;
  /** The roles the policy applies to; ["public"] for PUBLIC. Needed to accept stratum_control_plane. */
  roles?: string[];
}

export interface PolicyVerdict {
  /** True when a permissive policy exists and every permissive policy filters by tenant. */
  isolated: boolean;
  /**
   * Why the existing policies do not isolate the table, or null when they do
   * or when the table has no policies at all (a new policy can be added).
   */
  issue: string | null;
}

/** The session setting that holds the current tenant (set by @stratum-hq/db-adapters, see rls/session.ts). */
const TENANT_SETTING = "app.current_tenant_id";

/** A policy expression that reads the legacy setting of 1.x, or calls its function. */
const LEGACY_PATH = /app\.bypass_rls|stratum_legacy_bypass/i;

/** Return one reason for each policy that reads the legacy setting or calls the legacy function. */
export function legacyPolicyIssues(policies: PolicyRow[]): string[] {
  return policies
    .filter((p) => LEGACY_PATH.test(`${p.qual ?? ""} ${p.with_check ?? ""}`))
    .map(
      (p) =>
        `policy "${p.policyname.replace(/\s+/g, " ")}" reads app.bypass_rls or calls stratum_legacy_bypass(), ` +
        "which 2.0 refuses",
    );
}

/**
 * @param functionSchema - The schema of Stratum's tenants table, the only
 *   schema that may qualify stratum_subtree_tenant_ids(). When it is
 *   undefined, only the unqualified function counts.
 * @param controlRole - The control role. A policy named
 *   stratum_control_plane that applies to exactly this role is skipped.
 */
export function evaluatePolicies(
  policies: PolicyRow[],
  functionSchema?: string,
  controlRole: string = DEFAULT_CONTROL_ROLE,
): PolicyVerdict {
  if (policies.length === 0) return { isolated: false, issue: null };

  const legacy = legacyPolicyIssues(policies);
  if (legacy.length > 0) return { isolated: false, issue: legacy.join("; ") };

  const permissive = policies.filter(
    (p) => p.permissive === "PERMISSIVE" && !isControlPlanePolicy(p, controlRole),
  );
  if (permissive.length === 0) {
    return {
      isolated: false,
      issue: "has only restrictive policies; add a permissive policy that filters by tenant",
    };
  }

  const issues = permissive
    .map((p) => permissivePolicyIssue(p, functionSchema))
    .filter((i): i is string => i !== null);
  if (issues.length > 0) {
    return {
      isolated: false,
      issue: `${issues.join("; ")} (expected tenant_id = current_setting('${TENANT_SETTING}'))`,
    };
  }
  return { isolated: true, issue: null };
}
