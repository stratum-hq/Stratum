import fs from "node:fs";
import path from "node:path";

/** The SQL of the last migration that defines stratum_apply_control_role(). */
export function newestControlRoleMigration(): string {
  const dir = path.resolve(__dirname, "../migrations");
  const sql = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .filter((s) => s.includes("CREATE OR REPLACE FUNCTION stratum_apply_control_role("))
    .pop();
  if (sql === undefined) throw new Error("no migration defines stratum_apply_control_role()");
  return sql;
}
