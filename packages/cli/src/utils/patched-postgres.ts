/**
 * The lowest minor release of each major version that has the fixes for
 * CVE-2026-120154 and CVE-2026-116311. Both concern row-level security.
 * Update this table when PostgreSQL publishes a new fix for row-level
 * security.
 */
const LOWEST_PATCHED_MINOR: Readonly<Record<number, number>> = {
  15: 20,
  16: 16,
  17: 12,
  18: 7,
  19: 0,
};

const SECURITY_PAGE = "https://www.postgresql.org/support/security/";

export interface PatchedPostgresWarning {
  status: "warn";
  label: string;
  summary: string;
  details: string[];
}

/**
 * Returns a warning for a server that is older than the patched release of
 * its major version.
 *
 * @param versionNum The `server_version_num` of the server.
 * @returns `null` for a patched server, and for a major version that is not
 *   in the table.
 */
export function patchedPostgresCheck(versionNum: number): PatchedPostgresWarning | null {
  const major = Math.floor(versionNum / 10000);
  const minor = versionNum % 10000;
  const patched = LOWEST_PATCHED_MINOR[major];
  if (patched === undefined || minor >= patched) return null;

  return {
    status: "warn",
    label: "PostgreSQL patch level",
    summary: `PostgreSQL ${major}.${minor} misses a row-level security fix; the lowest patched release is ${major}.${patched}`,
    details: [`Upgrade to ${major}.${patched} or later: ${SECURITY_PAGE}`],
  };
}
