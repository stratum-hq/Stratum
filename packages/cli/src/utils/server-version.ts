/**
 * Return the failure that `health` and `doctor` print for a server that is too
 * old, or `null` for a supported server.
 *
 * @param version - The `server_version` of the server.
 */
export function serverVersionFailure(version: string): string | null {
  const major = parseInt(version.split(".")[0], 10);
  if (major >= 16) return null;
  return `PostgreSQL ${version} (16+ required)`;
}
