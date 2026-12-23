import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { APIError } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { createTenantPool } from "@stratum-hq/db-adapters";
import { StratumError } from "@stratum-hq/lib";
import { auth, ensureTenant } from "./auth.js";
import { pool, stratum } from "./stratum.js";

/**
 * Return the tenant of a request.
 *
 * Better Auth reads the active organization from the session and checks that the
 * user is a member of it. No value of the client selects the tenant.
 *
 * @param headers - The request headers, with the session cookie.
 * @returns The ID of an active Stratum tenant.
 * @throws APIError - No session, no active organization, or no membership.
 * @throws StratumError - The tenant is not active.
 */
async function tenantOfRequest(headers: Headers): Promise<string> {
  const member = await auth.api.getActiveMember({ headers });
  const tenantId = await ensureTenant(member.organizationId);
  // Refuse a suspended or archived tenant.
  await stratum.getTenant(tenantId);
  return tenantId;
}

async function readName(req: IncomingMessage): Promise<string | undefined> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) return undefined;
  }
  try {
    const { name } = JSON.parse(body) as { name?: unknown };
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function projects(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const tenantId = await tenantOfRequest(fromNodeHeaders(req.headers));
  // Each query of db runs in a transaction that sets the tenant, so row-level
  // security limits it to the rows of this tenant.
  const db = createTenantPool(pool, () => tenantId);

  if (req.method === "GET") {
    const result = await db.query("SELECT id, name FROM projects ORDER BY created_at");
    send(res, 200, result.rows);
  } else if (req.method === "POST") {
    const name = await readName(req);
    if (!name) return send(res, 400, { error: "name is required" });
    const result = await db.query(
      "INSERT INTO projects (tenant_id, name) VALUES ($1, $2) RETURNING id, name",
      [tenantId, name],
    );
    send(res, 201, result.rows[0]);
  } else {
    send(res, 405, { error: "Method not allowed" });
  }
}

const authHandler = toNodeHandler(auth);

// Stratum migrates on the admin login. Better Auth migrates on the application
// login, so its tables go into the schema of that login.
await stratum.initialize();
const { runMigrations } = await getMigrations(auth.options);
await runMigrations();

const port = Number(process.env.PORT ?? 3000);
createServer((req, res) => {
  if (req.url?.startsWith("/api/auth/")) return void authHandler(req, res);
  if (req.url !== "/api/projects") return send(res, 404, { error: "Not found" });
  projects(req, res).catch((err: unknown) => {
    if (err instanceof APIError || err instanceof StratumError) {
      return send(res, err.statusCode, { error: err.message });
    }
    console.error(err);
    send(res, 500, { error: "Internal server error" });
  });
}).listen(port, () => console.log(`Listening on http://localhost:${port}`));
