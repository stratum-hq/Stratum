/**
 * Decides whether the row-level security policies on a table restrict rows to
 * the current tenant, from the expressions PostgreSQL stores in pg_policies.
 *
 * `createPolicy` uses this before it keeps an existing tenant_isolation policy
 * or adds one, because a policy's name proves nothing about what it checks, and
 * PostgreSQL ORs permissive policies together: one permissive policy that does
 * not filter by tenant opens the table whatever tenant_isolation says.
 *
 * Rules:
 * - Every permissive policy must filter by tenant for the commands it covers:
 *   USING for SELECT, UPDATE, DELETE and ALL, WITH CHECK for INSERT, and WITH
 *   CHECK for UPDATE and ALL when it is set. This applies whatever roles the
 *   policy names, because this package cannot know which role the
 *   application connects as.
 * - Restrictive policies can only narrow access, so they may check anything.
 * - The tenant_isolation policy itself must be permissive, apply to ALL
 *   commands, and apply to PUBLIC, like the one `createPolicy` generates and
 *   every policy Stratum ships.
 *
 * The check recognises the form this package generates, with the operands in
 * either order, with casts, and inside an AND with other conditions. Anything
 * else is reported as not filtering by tenant, so an unusual but correct
 * policy is refused, never accepted.
 *
 * tablePolicyIssues, and so createPolicy, refuses every policy that reads
 * app.bypass_rls or calls stratum_legacy_bypass(), the legacy path of 1.x.
 *
 * A policy named stratum_control_plane counts as isolating only when it
 * applies to exactly the control role (default stratum_control): that role is
 * the library's own, and a session cannot join it by setting anything.
 *
 * It also recognises the subtree read of migration 031: the
 * stratum_subtree_tenant_ids() match ANDed with the app.tenant_scope =
 * 'subtree' check. That form counts only in the USING clause of a SELECT
 * policy. In any other policy, the same clause would let UPDATE or DELETE
 * reach a descendant's rows, and in WITH CHECK it would let a write name a
 * descendant.
 */

/** One row of pg_policies. */
export interface PolicyRow {
  policyname: string;
  /** "PERMISSIVE" or "RESTRICTIVE". */
  permissive: string;
  /** "ALL", "SELECT", "INSERT", "UPDATE" or "DELETE". */
  cmd: string;
  qual: string | null;
  with_check: string | null;
  /** The roles the policy applies to; ["public"] for PUBLIC. */
  roles: string[];
}

/** The session setting that holds the current tenant (see rls/session.ts). */
const TENANT_SETTING = "app.current_tenant_id";
/** The setting of the 1.x legacy path. No policy may read it. */
const BYPASS_SETTING = "app.bypass_rls";
/** The setting that opts a session in to the subtree read scope (migration 031). */
const SCOPE_SETTING = "app.tenant_scope";
/** The function that returns the current tenant and its descendants (migration 031). */
const SUBTREE_FUNCTION = "stratum_subtree_tenant_ids";
/** The function of the 1.x legacy path. No policy may call it. */
const LEGACY_FUNCTION = "stratum_legacy_bypass";
/** The policy of migration 032 that admits the control role. */
const CONTROL_POLICY = "stratum_control_plane";
/** The default control role of migration 032. */
export const DEFAULT_CONTROL_ROLE = "stratum_control";

/**
 * Index of the quote that closes the one at `open`, or -1. A doubled quote ends
 * here and opens again at once, so its text stays quoted.
 */
function closingQuote(expr: string, open: number): number {
  return expr.indexOf(expr[open], open + 1);
}

/** A string literal or a double-quoted identifier starts here. */
const isQuote = (ch: string) => ch === "'" || ch === '"';

/**
 * Drops whitespace and casts and lower-cases, but keeps string literals and
 * quoted identifiers as they are: a change there changes what they name.
 */
function normalize(expr: string): string {
  let out = "";
  let code = "";
  // Casts such as ::text, ::uuid and ::character varying (spaces already gone).
  const flush = () => {
    out += code.replace(/::[a-z_]+(?:\[\])?/g, "");
    code = "";
  };
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (isQuote(ch)) {
      const end = closingQuote(expr, i);
      const stop = end === -1 ? expr.length : end + 1;
      flush();
      out += expr.slice(i, stop);
      i = stop - 1;
    } else if (!/\s/.test(ch)) {
      code += ch.toLowerCase();
    }
  }
  flush();
  return out;
}

/** Index of the parenthesis that closes the one at `open`. */
function closingParen(expr: string, open: number): number {
  let depth = 0;
  for (let i = open; i < expr.length; i++) {
    const ch = expr[i];
    if (isQuote(ch)) {
      const end = closingQuote(expr, i);
      if (end === -1) return -1;
      i = end;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Removes parentheses that wrap the whole expression. */
function stripOuterParens(expr: string): string {
  let e = expr;
  while (e.startsWith("(") && e.endsWith(")") && closingParen(e, 0) === e.length - 1) {
    e = e.slice(1, -1);
  }
  return e;
}

/**
 * Splits a normalized expression on a top-level boolean operator. Whitespace
 * is gone, so the operator is found between a closing parenthesis and an
 * opening one, which is how PostgreSQL prints every operand of AND / OR.
 */
function splitTopLevel(expr: string, op: "and" | "or"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (isQuote(ch)) {
      const end = closingQuote(expr, i);
      if (end === -1) break;
      i = end;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && expr.startsWith(`${op}(`, i + 1)) {
        parts.push(expr.slice(start, i + 1));
        start = i + 1 + op.length;
      }
    }
  }
  parts.push(expr.slice(start));
  return parts.map(stripOuterParens);
}

/** Removes every parenthesis outside quotes; only safe on an operand with no AND / OR in it. */
function flatten(expr: string): string {
  return expr.replace(/'[^']*'|"[^"]*"|[()]/g, (m) => (m === "(" || m === ")" ? "" : m));
}

const SETTING_READ = `current_setting'${TENANT_SETTING.replace(".", "\\.")}'(?:,(?:true|false))?`;
/** The current tenant, read directly or through NULLIF(..., ''). */
const CURRENT_TENANT = `(?:nullif${SETTING_READ},''|${SETTING_READ})`;
const TENANT_MATCH = new RegExp(`^(?:tenant_id=${CURRENT_TENANT}|${CURRENT_TENANT}=tenant_id)$`);
const SCOPE_MATCH = new RegExp(
  `^current_setting'${SCOPE_SETTING.replace(".", "\\.")}'(?:,(?:true|false))?='subtree'$`,
);
/**
 * tenant_id = ANY ((SELECT stratum_subtree_tenant_ids())::uuid[]) after
 * normalize and flatten. PostgreSQL qualifies the function with its schema
 * when that schema is not on the search path of the reading session. Only the
 * schema that holds Stratum's tenants table, where migration 031 creates the
 * function, may qualify it: a function of the same name in another schema
 * could return any ids.
 */
function subtreeMatch(functionSchema: string | undefined): RegExp {
  let qualifier = "";
  if (functionSchema !== undefined) {
    // PostgreSQL quotes a name when it must, which includes reserved words. The
    // quoted form is exact for every name; the bare form only for a plain one.
    const forms = [`"${functionSchema.replace(/"/g, '""')}"`];
    if (/^[a-z_][a-z0-9_]*$/.test(functionSchema)) forms.push(functionSchema);
    qualifier = `(?:(?:${forms.map(escapeRegExp).join("|")})\\.)?`;
  }
  return new RegExp(`^tenant_id=anyselect${qualifier}${SUBTREE_FUNCTION}(?:as${SUBTREE_FUNCTION})?$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when the normalized expression only admits rows of the current tenant.
 * `subtree` matches the subtree function call that may appear in the
 * expression, or is null where the subtree read is not allowed.
 */
function filtersByTenant(expr: string, subtree: RegExp | null): boolean {
  const e = stripOuterParens(expr);

  const disjuncts = splitTopLevel(e, "or");
  // Every branch must be safe.
  if (disjuncts.length > 1) return disjuncts.every((d) => filtersByTenant(d, subtree));

  const conjuncts = splitTopLevel(e, "and");
  if (conjuncts.length > 1) {
    if (conjuncts.some((c) => filtersByTenant(c, subtree))) return true;
    // The subtree read of migration 031: the descendants of the current
    // tenant, only when the session opted in with app.tenant_scope.
    return (
      subtree !== null &&
      conjuncts.some((c) => SCOPE_MATCH.test(flatten(c))) &&
      conjuncts.some((c) => subtree.test(flatten(c)))
    );
  }

  return TENANT_MATCH.test(flatten(e));
}

/** A read of app.bypass_rls or a call of stratum_legacy_bypass(), the 1.x legacy path. */
const LEGACY_PATH = new RegExp(`${BYPASS_SETTING.replace(".", "\\.")}|${LEGACY_FUNCTION}`, "i");

/** An expression on one line, for messages. */
function oneLine(expr: string | null): string {
  return expr === null ? "none" : expr.replace(/\s+/g, " ");
}

/** Why one permissive policy lets rows of other tenants through, or null. */
function permissiveIssue(
  p: Pick<PolicyRow, "policyname" | "cmd" | "qual" | "with_check">,
  subtree: RegExp,
): string | null {
  const name = `policy "${oneLine(p.policyname)}" (${p.cmd})`;
  // INSERT policies have only WITH CHECK; SELECT and DELETE only USING. For
  // ALL and UPDATE a missing WITH CHECK means PostgreSQL reuses USING.
  if (p.cmd !== "INSERT") {
    // Only a SELECT policy may widen to the subtree: in any other policy the
    // same USING clause would let UPDATE or DELETE reach a descendant's rows.
    if (p.qual === null || !filtersByTenant(normalize(p.qual), p.cmd === "SELECT" ? subtree : null)) {
      return `${name} USING (${oneLine(p.qual)}) does not filter by tenant`;
    }
  }
  if (p.cmd === "INSERT" || p.with_check !== null) {
    if (p.with_check === null || !filtersByTenant(normalize(p.with_check), null)) {
      return `${name} WITH CHECK (${oneLine(p.with_check)}) does not filter by tenant`;
    }
  }
  return null;
}

/**
 * Why one permissive policy lets rows of other tenants through, or null when
 * it filters by tenant for every command it covers. Shared with the policy
 * checks of `@stratum-hq/cli`, so both apply the same expression rules.
 *
 * @param functionSchema - As for {@link tablePolicyIssues}.
 */
export function permissivePolicyIssue(
  p: Pick<PolicyRow, "policyname" | "cmd" | "qual" | "with_check">,
  functionSchema?: string,
): string | null {
  return permissiveIssue(p, subtreeMatch(functionSchema));
}

/**
 * True for the stratum_control_plane policy of migration 032 when it is
 * permissive and applies to exactly `controlRole`. Only that role's members
 * can use it, whatever it admits.
 */
export function isControlPlanePolicy(
  p: Pick<PolicyRow, "policyname" | "permissive"> & { roles?: string[] },
  controlRole: string = DEFAULT_CONTROL_ROLE,
): boolean {
  return (
    p.policyname === CONTROL_POLICY &&
    p.permissive === "PERMISSIVE" &&
    p.roles?.length === 1 &&
    p.roles[0] === controlRole
  );
}

/** Why the tenant_isolation policy is not the shape createPolicy generates, or null. */
function tenantIsolationShapeIssue(p: PolicyRow): string | null {
  const name = `policy "${oneLine(p.policyname)}"`;
  if (p.permissive !== "PERMISSIVE") {
    return `${name} is ${p.permissive.toLowerCase()}, not permissive`;
  }
  if (p.cmd !== "ALL") {
    return `${name} applies to ${p.cmd} only, not ALL commands`;
  }
  if (p.roles.length !== 1 || p.roles[0] !== "public") {
    return `${name} applies to roles ${p.roles.join(", ")}, not PUBLIC`;
  }
  return null;
}

/**
 * Every reason to refuse the table's policies: one of them does not isolate
 * the table by tenant, or uses the legacy path of 1.x. Empty when there is no
 * reason, or when the table has no policies.
 *
 * @param functionSchema - The schema of Stratum's tenants table, the only
 *   schema that may qualify stratum_subtree_tenant_ids(). When it is
 *   undefined, only the unqualified function counts.
 * @param controlRole - The control role of migration 032. A policy named
 *   stratum_control_plane that applies to exactly this role is accepted.
 */
export function tablePolicyIssues(
  policies: PolicyRow[],
  functionSchema?: string,
  controlRole: string = DEFAULT_CONTROL_ROLE,
): string[] {
  const subtree = subtreeMatch(functionSchema);
  const issues: string[] = [];
  for (const p of policies) {
    if (LEGACY_PATH.test(`${p.qual ?? ""} ${p.with_check ?? ""}`)) {
      issues.push(
        `policy "${oneLine(p.policyname)}" reads ${BYPASS_SETTING} or calls ${LEGACY_FUNCTION}(), ` +
          "the legacy path that 2.0 removes",
      );
      continue;
    }
    if (isControlPlanePolicy(p, controlRole)) {
      // Only the library's own role can use it, whatever it admits.
      continue;
    }
    if (p.policyname === "tenant_isolation") {
      const shape = tenantIsolationShapeIssue(p);
      if (shape !== null) {
        issues.push(shape);
        continue;
      }
    }
    if (p.permissive === "PERMISSIVE") {
      const issue = permissiveIssue(p, subtree);
      if (issue !== null) issues.push(issue);
    }
  }
  return issues;
}
