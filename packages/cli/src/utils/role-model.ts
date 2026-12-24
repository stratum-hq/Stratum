import type { RoleModelReport } from "@stratum-hq/lib";

/** One line of a role-model check, for `doctor` and `health`. */
export interface RoleModelCheck {
  status: "pass" | "fail" | "warn";
  label: string;
  summary: string;
  details?: string[];
}

/**
 * The checks of the role model of @stratum-hq/lib, from an
 * inspectRoleModel() report. In `doctor` and `health` the application login
 * is the one of `--database-url` and the admin login the one of
 * `--admin-database-url`. A problem of the application login is a failure,
 * as it is an error of `initialize()` with `enforceRls`. Each other problem is
 * a warning here; `doctor` and `health` raise the severity of the admin login.
 *
 * Before the control role is applied, only the hardening line, the application
 * login and the search path are reported: the checks of the admin login and of
 * the members have nothing to check against yet.
 */
export function roleModelChecks(report: RoleModelReport): RoleModelCheck[] {
  const searchPath: RoleModelCheck[] = report.searchPathIssue
    ? [
        {
          status: "warn",
          label: "Admin search path",
          summary: "A schema the application login can create would come first on it",
          details: [report.searchPathIssue],
        },
      ]
    : [];
  const app = report.appIssues ?? [];
  const appLogin: RoleModelCheck[] = [
    app.length === 0
      ? { status: "pass", label: "App role", summary: "Not a member or owner; no writes or credential reads" }
      : {
          status: "fail",
          label: "App role",
          summary: `${app.length} problem(s) with the application login`,
          details: [...app, "Fix: stratum db roles --apply --app-role <app login> --admin-role <admin login>"],
        },
  ];
  const controlAttributes: RoleModelCheck[] = report.controlRoleIssues.length
    ? [
        {
          status: "warn",
          label: "Control role attributes",
          summary: "Wider than the role model needs",
          details: report.controlRoleIssues,
        },
      ]
    : [];
  if (!report.migrated) {
    return [
      { status: "warn", label: "Control role", summary: "No control role model; run the Stratum migrations" },
      ...appLogin,
      ...searchPath,
    ];
  }
  if (!report.hardeningActive) {
    return [
      {
        status: "warn",
        label: "Control role",
        summary: "Hardening not active: the control role is not applied",
        details: ["Run `stratum db roles --apply` as a superuser (or the SQL it prints) to apply it."],
      },
      ...appLogin,
      ...controlAttributes,
      ...searchPath,
    ];
  }

  const checks: RoleModelCheck[] = [
    { status: "pass", label: "Control role", summary: `Hardening active (control role ${report.controlRole})` },
    ...controlAttributes,
    ...searchPath,
    ...appLogin,
  ];

  if (report.adminIssues !== null) {
    checks.push(
      report.adminIssues.length === 0
        ? { status: "pass", label: "Admin role", summary: `Can act as the control plane (${report.controlRole})` }
        : {
            status: "warn",
            label: "Admin role",
            summary: "The admin login cannot act as the control plane",
            details: report.adminIssues,
          },
    );
  }

  // Every member of the control role passes every Stratum policy.
  const others = report.controlMembers.filter((m) => m.role !== report.adminLogin);
  if (others.length === 0) {
    checks.push({
      status: "pass",
      label: "Control members",
      summary: report.adminLogin ? `Only the admin login (${report.adminLogin})` : "No member other than superusers",
    });
  } else if (report.adminLogin === null) {
    checks.push({
      status: "pass",
      label: "Control members",
      summary: `Members: ${others.map((m) => m.role).join(", ")}`,
      details: ["Each should be an admin login of the library. Pass --admin-database-url to check them against it."],
    });
  } else {
    checks.push({
      status: "warn",
      label: "Control members",
      summary: `Members other than the admin login: ${others.map((m) => m.role).join(", ")}`,
      details: [
        "A member of the control role passes every Stratum policy. Remove each one that is not an admin login of the library:",
        ...others.map((m) => `REVOKE "${report.controlRole}" FROM "${m.role}";`),
      ],
    });
  }

  return checks;
}
