import pg from "pg";
import { bootstrapRolesSql, inspectRoleModel, pinnedQuery, STRATUM_CONTROL_ROLE } from "@stratum-hq/lib";
import { connectDb, getConnectionString, quoteIdent, roleFlag } from "../utils/db.js";
import { roleModelChecks } from "../utils/role-model.js";
import * as log from "../utils/log.js";

/**
 * `stratum db roles`: the role model of @stratum-hq/lib.
 *
 * `db roles` prints, or with --apply runs, the bootstrap SQL of
 * bootstrapRolesSql(): the NOLOGIN control role, the admin login as its
 * member, the Stratum tables and functions the application login owns moved
 * to the admin login, the control role applied through
 * stratum_apply_control_role(), and the application login limited to SELECT
 * on the read-list tables. It touches Stratum's own objects only, never the
 * application's tables. --grant-references adds REFERENCES on tenants(id) for
 * the application login (opt-in).
 */
export async function db(args: string[], flags: Record<string, string | boolean>): Promise<void> {
  if (args[0] === "roles") {
    await roles(flags);
    return;
  }
  if (args[0]) {
    console.error(`Unknown command: db ${args[0]}`);
    console.error('Run "stratum help" for usage.');
  } else {
    console.error("Missing db command.");
    console.error("Usage: stratum db roles [--apply]");
  }
  process.exit(1);
}

/** The `--schema` flag, default public; the schema of the Stratum tables. */
function schemaFlag(flags: Record<string, string | boolean>): string {
  return roleFlag(flags, "schema") ?? "public";
}

/**
 * The control role for --apply: the --control-role flag, else the
 * connection's stratum.control_role setting, else the role this database's
 * stratum_control_plane policies already name, else stratum_control. This is
 * the order the migrations use. The policies are the ones on the tenants
 * table of `schema`, the Stratum schema.
 */
export async function resolveControlRole(pool: pg.Pool, flag: string | undefined, schema: string): Promise<string> {
  if (flag !== undefined) return flag;
  const res = await pinnedQuery<{ role: string | null }>(
    pool,
    `SELECT COALESCE(
              NULLIF(current_setting('stratum.control_role', true), ''),
              (SELECT min(r::text) FROM pg_policies p, unnest(p.roles) r
                WHERE p.tablename = 'tenants' AND p.policyname = 'stratum_control_plane' AND r::text <> 'public'
                  AND p.schemaname = $1::text)
            ) AS role`,
    [schema],
  );
  return res.rows[0]?.role ?? STRATUM_CONTROL_ROLE;
}

/**
 * Refuses --apply on a login that is neither a superuser nor the admin login
 * named by --admin-role. stratum_apply_control_role() grants the control role
 * to the login that runs it, and only the library's admin login may be a
 * member: on a single-login install that would be the application's login.
 */
async function refuseUnnamedMigratingLogin(pool: pg.Pool, adminRole: string | undefined): Promise<void> {
  const res = await pinnedQuery<{ me: string; su: boolean }>(
    pool,
    "SELECT current_user::text AS me, rolsuper AS su FROM pg_roles WHERE rolname = current_user",
  );
  const { me, su } = res.rows[0] ?? { me: "(unknown)", su: false };
  if (su || me === adminRole) return;
  throw new Error(
    `--apply runs as "${me}", which is not a superuser${adminRole === undefined ? "" : ` and not --admin-role ${adminRole}`}. ` +
      "Applying the role model makes the login that runs it a member of the control role, which passes every " +
      "Stratum policy, so it must be the library's admin login. Run it as a superuser, or pass that login as " +
      `--admin-role (--admin-role ${me} if this login is the admin login and not the application's).`,
  );
}

/**
 * The role-model SQL, plus, with --grant-references, REFERENCES on
 * tenants(id) for the application login. That grant is opt-in: it lets the
 * application's tables have a foreign key to tenants (stratum migrate adds
 * one), and it also lets the login create references that make deleting a
 * tenant fail.
 */
function rolesSql(
  flags: Record<string, string | boolean>,
  options: { adminRole?: string; appRole?: string; controlRole?: string; schema: string },
): string {
  const sql = bootstrapRolesSql(options);
  if (flags["grant-references"] !== true) return sql;
  return (
    `${sql}-- Opt-in (--grant-references): foreign keys from the application's tables to tenants(id).\n` +
    `GRANT REFERENCES (id) ON ${quoteIdent(options.schema)}.tenants TO ${quoteIdent(options.appRole as string)};\n`
  );
}

async function roles(flags: Record<string, string | boolean>): Promise<void> {
  const adminRole = roleFlag(flags, "admin-role");
  const appRole = roleFlag(flags, "app-role");
  const controlFlag = roleFlag(flags, "control-role");
  const schema = schemaFlag(flags);
  if (adminRole !== undefined && adminRole === appRole) {
    throw new Error("--admin-role and --app-role must be different logins.");
  }
  if (flags["grant-references"] === true && appRole === undefined) {
    throw new Error("--grant-references needs --app-role: it grants REFERENCES on tenants(id) to that login.");
  }

  if (flags["apply"] !== true) {
    // Print only: no connection, so the output is SQL that can be piped to psql.
    const sql = rolesSql(flags, { adminRole, appRole, controlRole: controlFlag, schema });
    console.log("-- Generated by `stratum db roles`. Review it, then run it once as a superuser,");
    console.log("-- or apply it with `stratum db roles --apply --database-url <superuser url>`.");
    console.log("-- The script is one transaction: after an error, it changes nothing.");
    console.log("-- With psql, add -v ON_ERROR_STOP=1, so that the exit code shows the error.");
    console.log("-- On managed PostgreSQL, where that login is not a superuser, run it as the admin login");
    console.log("-- and name it: --admin-role <that login>.");
    if (adminRole === undefined || appRole === undefined) {
      console.log("-- Without --admin-role and --app-role this only creates and applies the control role.");
      console.log("-- A login that is not a superuser can apply it only with --admin-role <that login>.");
    }
    // psql runs each statement on its own, also after an error.
    console.log(`BEGIN;\n${sql}COMMIT;`);
    return;
  }

  log.heading("Stratum role model: apply");
  const pool = await connectDb(flags);
  try {
    await refuseUnnamedMigratingLogin(pool, adminRole);
    const controlRole = await resolveControlRole(pool, controlFlag, schema);
    for (const [flag, role] of [["--admin-role", adminRole], ["--app-role", appRole]] as const) {
      if (role === undefined) continue;
      const exists = await pinnedQuery(pool, "SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.rows.length === 0) {
        throw new Error(
          `${flag} ${role}: no such role. Create the login first, for example: ` +
            `CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;`,
        );
      }
    }
    if (adminRole === undefined || appRole === undefined) {
      log.info(
        "Without --admin-role and --app-role only the control role is created and applied. On managed " +
          "PostgreSQL, where the login that runs this is not a superuser, run it as the admin login with " +
          "--admin-role <that login>.",
      );
    }

    const sql = rolesSql(flags, { adminRole, appRole, controlRole, schema });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Applying the role model failed: ${msg}\n` +
          "  Run it as a superuser, or as a role with CREATEROLE that owns the Stratum tables.",
      );
    } finally {
      client.release();
    }
    log.success(`Applied the role model (control role ${controlRole}, schema ${schema})`);
    if (flags["grant-references"] === true) log.info(`Granted REFERENCES (id) on tenants to ${appRole}.`);

    const report = await withSchemaPool(flags, schema, (verify) =>
      inspectRoleModel({ pool: verify, appRole, adminRole, controlRole }),
    );
    console.log();
    let active = true;
    for (const check of roleModelChecks(report)) {
      if (check.label === "Control role" && check.status !== "pass") active = false;
      const line = `${check.label}: ${check.summary}`;
      if (check.status === "pass") log.success(line);
      else if (check.status === "warn") log.warn(line);
      else log.fail(line);
      check.details?.forEach((d) => log.dim(`  ${d}`));
    }
    console.log();
    if (!active) {
      log.fail("The control role is not applied; the hardening is not active.");
      process.exit(1);
    }
    log.info("Next: deploy with adminPool (DATABASE_ADMIN_URL).");
    console.log();
  } finally {
    await pool.end();
  }
}

/** Runs `fn` with a pool on the --database-url connection whose search_path is `schema`. */
async function withSchemaPool<T>(
  flags: Record<string, string | boolean>,
  schema: string,
  fn: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  const pool = new pg.Pool({
    connectionString: getConnectionString(flags),
    max: 1,
    options: `-c search_path=${quoteIdent(schema)}`,
  });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}
