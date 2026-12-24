import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Stratum } from "@stratum-hq/lib";
import {
  getPool,
  closePool,
  runMigrations,
  cleanTestData,
  getAdminPool,
  getAppPool,
  useControlPlaneLogins,
} from "./helpers/db.js";
import { uniqueSlug } from "./helpers/fixtures.js";

/**
 * A tenant-scoped admin key manages the API keys of its own tenant and of the
 * tenants below it, and unknown paths count against the rate limit.
 */

process.env.JWT_SECRET = "integration-test-jwt-secret";
process.env.RATE_LIMIT_MAX = "40";

type ControlPlaneApp = typeof import("../../control-plane/dist/app.js");
type ControlPlaneDb = typeof import("../../control-plane/dist/db/connection.js");

let app: Awaited<ReturnType<ControlPlaneApp["buildApp"]>>;
let cpDb: ControlPlaneDb;
let stratum: Stratum;

beforeAll(async () => {
  await runMigrations();
  await cleanTestData();
  stratum = new Stratum({ pool: getAppPool(), adminPool: getAdminPool() });
  const cpApp: ControlPlaneApp = await import("../../control-plane/dist/app.js");
  cpDb = await import("../../control-plane/dist/db/connection.js");
  restoreLogins = useControlPlaneLogins();
  app = await cpApp.buildApp();
  app.log.level = "silent";
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await cpDb.closePool();
  await cleanTestData();
  await closePool();
  restoreLogins();
});

it("lists, rotates and revokes keys of the subtree, and of no other tenant", async () => {
  const make = (parent_id?: string) => stratum.createTenant({ name: "T", slug: uniqueSlug("ks"), parent_id });
  const own = await make();
  const child = await make(own.id);
  const foreign = await make();
  const admin = await stratum.createApiKey(own.id, "admin");
  await getPool().query("UPDATE api_keys SET scopes = $2 WHERE id = $1", [admin.id, ["read", "write", "admin"]]);
  const childKey = await stratum.createApiKey(child.id, "child");
  const foreignKey = await stratum.createApiKey(foreign.id, "foreign");
  const call = (method: "GET" | "POST" | "DELETE", url: string) =>
    app.inject({ method, url: `/api/v1/api-keys${url}`, headers: { "x-api-key": admin.plaintext_key } });

  const ids = async (url: string) => ((await call("GET", url)).json() as { id: string }[]).map((k) => k.id);
  expect(await ids("")).toEqual([admin.id]);
  expect(await ids(`?tenant_id=${child.id}`)).toEqual([childKey.id]);
  expect((await call("GET", `?tenant_id=${foreign.id}`)).statusCode).toBe(403);

  expect((await call("POST", `/${foreignKey.id}/rotate`)).statusCode).toBe(404);
  expect((await call("DELETE", `/${foreignKey.id}`)).statusCode).toBe(404);
  expect(await stratum.validateApiKey(foreignKey.plaintext_key)).not.toBeNull();

  const rotated = await call("POST", `/${childKey.id}/rotate`);
  expect(rotated.statusCode).toBe(201);
  expect((await call("DELETE", `/${rotated.json().id}`)).statusCode).toBe(204);
  expect(await stratum.validateApiKey(rotated.json().plaintext_key)).toBeNull();
});

let restoreLogins: () => void;

describe("unknown paths", () => {
  it("answers 429 once a client is over the limit", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 45; i++) {
      codes.push((await app.inject({ method: "GET", url: `/no-such-path-${i}`, remoteAddress: "192.0.2.10" })).statusCode);
    }
    expect(codes[0]).toBe(401);
    expect(codes.at(-1)).toBe(429);
  });
});
