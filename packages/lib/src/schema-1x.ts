import type { StratumPolicy } from "./stratum-policies.js";

/**
 * The schema of 1.11, as the preconditions of the 2.0 migration expect it.
 * These lists describe a released schema, so a change of the 2.x schema does
 * not change them.
 */

/** The tables of the 1.11 schema, `_migrations` included. */
export const TABLES_1X: readonly string[] = Object.freeze([
  "_migrations",
  "abac_policies",
  "api_keys",
  "audit_logs",
  "config_entries",
  "consent_records",
  "permission_policies",
  "principal_roles",
  "regions",
  "roles",
  "stratum_security",
  "tenant_domains",
  "tenants",
  "usage_events",
  "webhook_deliveries",
  "webhook_events",
  "webhooks",
]);

/** The tables of 1.11 with row-level security. */
export const RLS_TABLES_1X: readonly string[] = Object.freeze(TABLES_1X.filter((t) => t !== "_migrations"));

/** The names of the functions of 1.11. */
export const FUNCTIONS_1X: readonly string[] = Object.freeze([
  "update_updated_at_column",
  "maintain_ancestry_ltree",
  "propagate_ancestry_ltree",
  "refuse_tenant_parent_cycle",
  "refuse_tenant_tree_column_change",
  "stratum_subtree_tenant_ids",
  "stratum_legacy_bypass",
  "stratum_apply_control_role",
]);

/**
 * The md5 of the body (pg_proc.prosrc) of each 1.11 function that
 * stratum_apply_control_role() does not re-create.
 */
export const FUNCTION_BODY_MD5_1X: Readonly<Record<string, string>> = Object.freeze({
  update_updated_at_column: "301a884953d37769916294bb60562e05",
  maintain_ancestry_ltree: "ddce857b77ffe5dad27239825949c886",
  propagate_ancestry_ltree: "a79bc2cb286893cb622c336876491759",
  stratum_apply_control_role: "c5b73cf28506850bd4fce4b02a7442e2",
});

/** The md5 of bodies that an earlier 1.x migration gave a function. 1.11 accepts them. */
export const SUPERSEDED_FUNCTION_BODY_MD5_1X: Readonly<Record<string, readonly string[]>> = Object.freeze({
  stratum_apply_control_role: ["78e5309852d1a441403e8d7f743b9446"],
});

/** The tables whose rows carry tenant_id, in 1.11 as in 2.0. */
const TENANT_ID_TABLES = [
  "config_entries",
  "permission_policies",
  "audit_logs",
  "webhook_events",
  "webhooks",
  "consent_records",
  "abac_policies",
  "api_keys",
  "tenant_domains",
  "roles",
  "usage_events",
];

/** The policies of 1.11, with the placeholder %1$I for the schema. */
export function policies1x(): StratumPolicy[] {
  const legacy = "(SELECT %1$I.stratum_legacy_bypass())";
  const current = "NULLIF(current_setting('app.current_tenant_id', true), '')::uuid";
  const subtreeIds = "((SELECT %1$I.stratum_subtree_tenant_ids())::uuid[])";
  const scope = "current_setting('app.tenant_scope', true) = 'subtree'";
  // Rows scoped through the tenant_id of a parent table.
  const viaParent: Record<string, string> = {
    webhook_deliveries: "SELECT 1 FROM %1$I.webhook_events we WHERE we.id = webhook_deliveries.event_id AND we.tenant_id",
    principal_roles: "SELECT 1 FROM %1$I.roles r WHERE r.id = principal_roles.role_id AND r.tenant_id",
  };

  const policies: StratumPolicy[] = [];
  const isolation = (table: string, own: string): void => {
    const expr = `${legacy} OR ${own}`;
    policies.push({ table, name: "tenant_isolation", cmd: "ALL", to: "public", using: expr, check: expr });
  };
  const subtree = (table: string, own: string): void => {
    policies.push({ table, name: "tenant_subtree_read", cmd: "SELECT", to: "public", using: `${scope} AND ${own}`, check: null });
  };

  for (const table of TENANT_ID_TABLES) isolation(table, `tenant_id = ${current}`);
  isolation("tenants", `id = ${current}`);
  for (const [table, join] of Object.entries(viaParent)) isolation(table, `EXISTS (${join} = ${current})`);

  // webhooks, api_keys and tenant_domains have no subtree read.
  for (const table of TENANT_ID_TABLES.filter((t) => !["webhooks", "api_keys", "tenant_domains"].includes(t))) {
    const sensitive = table === "config_entries" ? " AND NOT sensitive" : "";
    subtree(table, `tenant_id = ANY ${subtreeIds}${sensitive}`);
  }
  subtree("tenants", `id = ANY ${subtreeIds}`);
  for (const [table, join] of Object.entries(viaParent)) subtree(table, `EXISTS (${join} = ANY ${subtreeIds})`);

  policies.push({ table: "regions", name: "stratum_legacy_bypass", cmd: "ALL", to: "public", using: legacy, check: legacy });
  for (const table of RLS_TABLES_1X) {
    policies.push({ table, name: "stratum_control_plane", cmd: "ALL", to: "control", using: "true", check: "true" });
  }
  return policies;
}

/** A function that stratum_apply_control_role() of 1.11 creates for the control role. */
export interface ControlRoleFunction {
  name: string;
  securityDefiner: boolean;
  stable: boolean;
  /** The body as a format() template: %1$I is the schema, %2$L is the control role. */
  body: string;
}

export const CONTROL_ROLE_FUNCTIONS_1X: readonly ControlRoleFunction[] = Object.freeze([
  {
    name: "stratum_legacy_bypass",
    securityDefiner: true,
    stable: true,
    body: `
BEGIN
  IF pg_catalog.current_setting('app.bypass_rls', true) IS DISTINCT FROM 'on' THEN
    RETURN false;
  END IF;
  RETURN coalesce((SELECT s.legacy_guc_bypass FROM %1$I.stratum_security s WHERE s.id), false);
END;
`,
  },
  {
    name: "stratum_subtree_tenant_ids",
    securityDefiner: true,
    stable: true,
    body: `
  WITH cur AS (
    SELECT t.id, pg_catalog.rtrim(t.ancestry_path, '/') || '/' || t.id::text AS sub
    FROM %1$I.tenants t
    WHERE t.id = NULLIF(pg_catalog.current_setting('app.current_tenant_id', true), '')::uuid
  )
  SELECT coalesce(pg_catalog.array_agg(s.id), '{}'::uuid[])
  FROM (
    SELECT cur.id FROM cur
    UNION ALL
    SELECT d.id
    FROM cur
    JOIN %1$I.tenants d
      ON d.ancestry_path OPERATOR(pg_catalog.~>=~) cur.sub
     AND d.ancestry_path OPERATOR(pg_catalog.~<~) (cur.sub || '0')
     AND (d.ancestry_path = cur.sub OR d.ancestry_path LIKE cur.sub || '/%%')
  ) s
    `,
  },
  {
    name: "refuse_tenant_parent_cycle",
    securityDefiner: true,
    stable: false,
    body: `
BEGIN
  IF NEW.parent_id = NEW.id OR EXISTS (
    WITH RECURSIVE up(id, parent_id, seen) AS (
      SELECT t.id, t.parent_id, ARRAY[t.id]
      FROM %1$I.tenants t
      WHERE t.id = NEW.parent_id
      UNION ALL
      SELECT t.id, t.parent_id, up.seen OPERATOR(pg_catalog.||) t.id
      FROM %1$I.tenants t
      JOIN up ON t.id = up.parent_id
      WHERE t.id OPERATOR(pg_catalog.<>) ALL (up.seen)
    )
    SELECT 1 FROM up WHERE up.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'tenant %% cannot be its own ancestor (parent_id cycle)', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
    `,
  },
  {
    name: "refuse_tenant_tree_column_change",
    securityDefiner: false,
    stable: false,
    body: `
    BEGIN
      IF (
           NEW.parent_id IS DISTINCT FROM OLD.parent_id
        OR NEW.ancestry_path IS DISTINCT FROM OLD.ancestry_path
        OR NEW.depth IS DISTINCT FROM OLD.depth
        OR NEW.ancestry_ltree::text IS DISTINCT FROM OLD.ancestry_ltree::text
      ) AND NOT pg_catalog.pg_has_role(current_user, %2$L, 'USAGE')
        AND NOT (SELECT %1$I.stratum_legacy_bypass()) THEN
        RAISE EXCEPTION 'tenant %% tree columns (parent_id, ancestry_path, depth, ancestry_ltree) change only through the Stratum control role', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END;
    `,
  },
]);
