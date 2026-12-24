import { describe, it, expect } from "vitest";
import { permissivePolicyIssue, tablePolicyIssues, type PolicyRow } from "../rls/policy-check.js";

// Expressions below are in the deparsed form PostgreSQL 16 stores in pg_policies.
const GENERATED =
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";
const WITH_BYPASS =
  "((current_setting('app.bypass_rls'::text, true) = 'on'::text) OR " +
  "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid))";

// The read-only subtree policy of migration 031, as pg_policies stores it.
const SUBTREE_IDS =
  "(tenant_id = ANY (( SELECT stratum_subtree_tenant_ids() AS stratum_subtree_tenant_ids)::uuid[]))";
const SCOPE_SUBTREE = "(current_setting('app.tenant_scope'::text, true) = 'subtree'::text)";
const SUBTREE_READ = `(${SCOPE_SUBTREE} AND ${SUBTREE_IDS})`;

function policy(overrides: Partial<PolicyRow>): PolicyRow {
  return {
    policyname: "tenant_isolation",
    permissive: "PERMISSIVE",
    cmd: "ALL",
    qual: GENERATED,
    with_check: null,
    roles: ["public"],
    ...overrides,
  };
}

describe("tablePolicyIssues", () => {
  describe("accepts policies that filter by tenant", () => {
    const cases: Array<[string, PolicyRow[]]> = [
      ["no policies", []],
      ["the policy createPolicy generates", [policy({})]],
      ["without NULLIF", [policy({ qual: "(tenant_id = (current_setting('app.current_tenant_id'::text))::uuid)" })]],
      [
        "with the operands reversed",
        [policy({ qual: "((NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid = tenant_id)" })],
      ],
      ["ANDed with another condition", [policy({ qual: `(${GENERATED} AND (deleted_at IS NULL))` })]],
      ["with a matching WITH CHECK", [policy({ with_check: GENERATED })]],
      [
        "other per-command permissive policies that filter",
        [
          policy({}),
          policy({ policyname: "r", cmd: "SELECT", roles: ["app_user"] }),
          policy({ policyname: "w", cmd: "INSERT", qual: null, with_check: GENERATED }),
        ],
      ],
      [
        "the read-only subtree policy of migration 031 next to tenant_isolation",
        [policy({}), policy({ policyname: "tenant_subtree_read", cmd: "SELECT", qual: SUBTREE_READ })],
      ],
      [
        "the subtree policy with a schema-qualified function",
        [
          policy({}),
          policy({
            policyname: "tenant_subtree_read",
            cmd: "SELECT",
            qual: SUBTREE_READ.replace("SELECT stratum_", "SELECT public.stratum_"),
          }),
        ],
      ],
      [
        "the subtree policy with the conditions reversed",
        [policy({}), policy({ policyname: "tenant_subtree_read", cmd: "SELECT", qual: `(${SUBTREE_IDS} AND ${SCOPE_SUBTREE})` })],
      ],
      [
        "a restrictive policy on another condition",
        [policy({}), policy({ policyname: "extra", permissive: "RESTRICTIVE", qual: "true" })],
      ],
    ];
    for (const [name, policies] of cases) {
      it(name, () => {
        expect(tablePolicyIssues(policies, "public")).toEqual([]);
      });
    }
  });

  describe("reports policies that do not isolate by tenant", () => {
    const cases: Array<[string, PolicyRow[], RegExp]> = [
      ["USING (true)", [policy({ qual: "true" })], /USING \(true\) does not filter by tenant/],
      [
        "a different setting",
        [policy({ qual: "(tenant_id = (current_setting('app.other_tenant'::text, true))::uuid)" })],
        /does not filter by tenant/,
      ],
      ["the tenant match ORed with true", [policy({ qual: `(${GENERATED} OR true)` })], /does not filter by tenant/],
      [
        "the bypass alone",
        [policy({ qual: "(current_setting('app.bypass_rls'::text, true) = 'on'::text)" })],
        /reads app\.bypass_rls/,
      ],
      ["the 1.x bypass ORed with the tenant match", [policy({ qual: WITH_BYPASS })], /reads app\.bypass_rls/],
      ["the 1.x bypass in WITH CHECK only", [policy({ with_check: WITH_BYPASS })], /reads app\.bypass_rls/],
      [
        "a restrictive policy that reads the setting in another case",
        [
          policy({}),
          policy({ policyname: "r", permissive: "RESTRICTIVE", qual: "(current_setting('App.Bypass_RLS'::text) <> 'x'::text)" }),
        ],
        /"r" reads app\.bypass_rls/,
      ],
      ["a WITH CHECK of true", [policy({ with_check: "true" })], /WITH CHECK \(true\) does not filter by tenant/],
      ["a restrictive tenant_isolation", [policy({ permissive: "RESTRICTIVE" })], /restrictive, not permissive/],
      ["a tenant_isolation for SELECT only", [policy({ cmd: "SELECT" })], /SELECT only, not ALL commands/],
      ["a tenant_isolation for specific roles", [policy({ roles: ["app_user"] })], /roles app_user, not PUBLIC/],
      [
        "another permissive policy that does not filter",
        [policy({}), policy({ policyname: "open_read", cmd: "SELECT", qual: "true" })],
        /"open_read" \(SELECT\) USING \(true\) does not filter by tenant/,
      ],
      [
        "another permissive policy for a specific role that does not filter",
        [policy({}), policy({ policyname: "admin_all", roles: ["admin"], qual: "true" })],
        /"admin_all" \(ALL\) USING \(true\)/,
      ],
      [
        "a subtree read without the scope check, which widens every session",
        [policy({}), policy({ policyname: "s", cmd: "SELECT", qual: SUBTREE_IDS })],
        /"s" \(SELECT\) USING/,
      ],
      [
        "a subtree read whose scope check names another value",
        [policy({}), policy({ policyname: "s", cmd: "SELECT", qual: SUBTREE_READ.replace("'subtree'", "'all'") })],
        /"s" \(SELECT\) USING/,
      ],
      [
        "a subtree read through a function whose name only ends like the subtree function",
        [
          policy({}),
          policy({
            policyname: "s",
            cmd: "SELECT",
            qual: SUBTREE_READ.replace("SELECT stratum_", "SELECT public_stratum_"),
          }),
        ],
        /"s" \(SELECT\) USING/,
      ],
      [
        "a subtree read through evil.stratum_subtree_tenant_ids(), a schema that does not hold tenants",
        [
          policy({}),
          policy({
            policyname: "s",
            cmd: "SELECT",
            qual: SUBTREE_READ.replace("SELECT stratum_", "SELECT evil.stratum_"),
          }),
        ],
        /"s" \(SELECT\) USING/,
      ],
      [
        "a subtree read ORed with the scope check",
        [policy({}), policy({ policyname: "s", cmd: "SELECT", qual: `(${SCOPE_SUBTREE} OR ${SUBTREE_IDS})` })],
        /"s" \(SELECT\) USING/,
      ],
      [
        "a subtree predicate in a policy for ALL commands, which lets DELETE reach descendants",
        [policy({}), policy({ policyname: "s", cmd: "ALL", qual: SUBTREE_READ })],
        /"s" \(ALL\) USING/,
      ],
      [
        "a subtree predicate in an INSERT WITH CHECK",
        [policy({}), policy({ policyname: "s", cmd: "INSERT", qual: null, with_check: SUBTREE_READ })],
        /"s" \(INSERT\) WITH CHECK/,
      ],
      [
        "a permissive INSERT policy with WITH CHECK (true)",
        [policy({}), policy({ policyname: "open_insert", cmd: "INSERT", qual: null, with_check: "true" })],
        /"open_insert" \(INSERT\) WITH CHECK \(true\)/,
      ],
    ];
    for (const [name, policies, message] of cases) {
      it(name, () => {
        expect(tablePolicyIssues(policies, "public").join("; ")).toMatch(message);
      });
    }
  });

  describe("the schema that may qualify the subtree function", () => {
    const qualified = (schema: string) => [
      policy({}),
      policy({
        policyname: "tenant_subtree_read",
        cmd: "SELECT",
        qual: SUBTREE_READ.replace("SELECT stratum_", `SELECT ${schema}.stratum_`),
      }),
    ];

    it("accepts the function qualified with the schema of the tenants table", () => {
      expect(tablePolicyIssues(qualified("tenancy"), "tenancy")).toEqual([]);
    });

    it("accepts a quoted schema name as PostgreSQL prints it", () => {
      expect(tablePolicyIssues(qualified('"Tenancy"'), "Tenancy")).toEqual([]);
    });

    it("rejects public.stratum_subtree_tenant_ids() when tenants is in another schema", () => {
      expect(tablePolicyIssues(qualified("public"), "tenancy").join("; ")).toMatch(/USING/);
    });

    it("rejects any qualified function when the tenants schema is unknown", () => {
      expect(tablePolicyIssues(qualified("public")).join("; ")).toMatch(/USING/);
    });

    it("accepts the unqualified function when the tenants schema is unknown", () => {
      const policies = [policy({}), policy({ policyname: "tenant_subtree_read", cmd: "SELECT", qual: SUBTREE_READ })];
      expect(tablePolicyIssues(policies)).toEqual([]);
    });
  });
});

describe("the control role model of migration 032", () => {
  const TENANT = "(tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)";
  const LEGACY = (fn = "stratum_legacy_bypass") =>
    `(( SELECT ${fn}() AS stratum_legacy_bypass) OR ${TENANT})`;
  const control = (overrides: Partial<PolicyRow>) =>
    policy({ policyname: "stratum_control_plane", qual: "true", with_check: "true", roles: ["stratum_control"], ...overrides });

  it("refuses tenant_isolation in the legacy form of migration 032", () => {
    expect(tablePolicyIssues([policy({ qual: LEGACY(), with_check: LEGACY() })], "public").join("; ")).toMatch(
      /"tenant_isolation".*calls stratum_legacy_bypass\(\)/,
    );
  });

  it("reports the legacy form in permissivePolicyIssue too", () => {
    for (const qual of [LEGACY(), WITH_BYPASS]) {
      expect(permissivePolicyIssue(policy({ qual }), "public")).toMatch(/USING .* does not filter by tenant/);
      expect(permissivePolicyIssue(policy({ with_check: qual }), "public")).toMatch(/WITH CHECK .* does not filter/);
    }
  });

  it("accepts stratum_control_plane for exactly the control role", () => {
    expect(tablePolicyIssues([policy({}), control({})], "public")).toEqual([]);
  });

  it("accepts stratum_control_plane for a configured control role", () => {
    expect(tablePolicyIssues([policy({}), control({ roles: ["acme_control"] })], "public", "acme_control")).toEqual([]);
  });

  it("rejects stratum_control_plane for PUBLIC, another role, or more than the control role", () => {
    for (const roles of [["public"], ["stratum_app"], ["stratum_control", "stratum_app"]]) {
      expect(tablePolicyIssues([policy({}), control({ roles })], "public").join("; ")).toMatch(
        /"stratum_control_plane" \(ALL\) USING \(true\)/,
      );
    }
  });

  it("rejects stratum_control_plane for the default role when another control role is configured", () => {
    expect(tablePolicyIssues([policy({}), control({})], "public", "acme_control").join("; ")).toMatch(
      /stratum_control_plane/,
    );
  });

  it("rejects another policy name for the control role that does not filter by tenant", () => {
    expect(tablePolicyIssues([policy({}), control({ policyname: "admin_all" })], "public").join("; ")).toMatch(
      /"admin_all"/,
    );
  });
});

describe("quoted identifiers", () => {
  /** A tenant_isolation policy next to a subtree policy that calls the function in the schema `qualifier`. */
  const subtree = (qualifier: string): PolicyRow[] => [
    policy({}),
    policy({
      policyname: "tenant_subtree_read",
      cmd: "SELECT",
      qual: SUBTREE_READ.replace("SELECT stratum_", () => `SELECT ${qualifier}.stratum_`),
    }),
  ];

  it.each([
    ["a space", "my strat", '"my strat"'],
    ["a capital letter", "Stratum", '"Stratum"'],
    ["a dash", "my-strat", '"my-strat"'],
    ["a parenthesis", "a)b(", '"a)b("'],
    ["a quote", 'a"b', '"a""b"'],
    ["a single quote", "a'b", '"a\'b"'],
    ["the text of an OR", "x) or (y", '"x) or (y"'],
    ["the text of a cast", "a::text", '"a::text"'],
    ["a dollar sign", "a$b", '"a$b"'],
    ["a reserved word", "user", '"user"'],
  ])("accepts the subtree policy in a schema with %s", (_name, schema, qualifier) => {
    expect(tablePolicyIssues(subtree(qualifier), schema)).toEqual([]);
  });

  it.each([
    ["Stratum", "stratum"],
    ["stratum", '"Stratum"'],
    ["my strat", '"My Strat"'],
    ["my strat", '"mystrat"'],
    ["mystrat", '"my strat"'],
    ["x", '"x) or (y"'],
  ])("refuses a function of another schema than %j, such as %s", (schema, qualifier) => {
    expect(tablePolicyIssues(subtree(qualifier), schema)).toHaveLength(1);
  });

  it.each(['"tenant_id "', '"Tenant_Id"', '"tenant_id)"', '"x) OR (tenant_id"'])(
    "refuses a policy that compares the column %s with the tenant",
    (column) => {
      const qual = GENERATED.replace("tenant_id =", () => `${column} =`);
      expect(tablePolicyIssues([policy({ qual })])).toHaveLength(1);
    },
  );

  it("refuses a setting value that only looks like subtree after a change of the literal", () => {
    const qual = SUBTREE_READ.replace("'subtree'", "'(subtree)'");
    expect(tablePolicyIssues([policy({}), policy({ policyname: "s", cmd: "SELECT", qual })], "public")).toHaveLength(1);
  });
});
