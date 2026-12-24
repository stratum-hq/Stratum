/** The server precondition of the 2.0 schema: PostgreSQL 16 or later. */

/** The oldest server that Stratum 2.0 supports, as `server_version_num` states it. */
export const MIN_SERVER_VERSION_NUM = 160000;

/**
 * Return true when the server is one that Stratum 2.0 supports.
 *
 * @param versionNum - The `server_version_num` of the server.
 */
export function meetsServerVersion(versionNum: number): boolean {
  return versionNum >= MIN_SERVER_VERSION_NUM;
}

/**
 * The server precondition for SQL that runs without migrate().
 * An older server does not know the membership options of the role model,
 * so the statement stops the script with a clear message.
 */
export const SERVER_VERSION_GUARD_SQL = `DO $$ BEGIN
  IF current_setting('server_version_num')::int < ${MIN_SERVER_VERSION_NUM} THEN
    RAISE EXCEPTION 'Stratum needs PostgreSQL 16 or later. The server is PostgreSQL %. Upgrade the server.',
      current_setting('server_version')
      USING ERRCODE = 'feature_not_supported';
  END IF;
END $$;`;
