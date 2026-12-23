import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type pg from "pg";
import { QueryTypes, Sequelize } from "sequelize";
import { sequelizeWithTenantScope } from "@stratum-hq/db-adapters";
import { getPool, closePool } from "./helpers/db.js";

/**
 * sequelizeWithTenantScope (SHARED_RLS) with a real Sequelize client against
 * real Postgres. The client runs as a non-superuser, NOBYPASSRLS role on a
 * FORCE RLS table, so rows are visible only if the tenant context is set on
 * the query's own transaction.
 */

const APP_ROLE = "stratum_sequelize_rls_test";
const TENANT_A = "0a0a0a0a-0000-4000-8000-0000000000ea";
const TENANT_B = "0b0b0b0b-0000-4000-8000-0000000000eb";
const URL = process.env.DATABASE_URL ||
  "postgresql://stratum_test:stratum_test@localhost:5433/stratum_test";

let admin: pg.Pool;
let sequelize: Sequelize;
let tenantId = TENANT_A;
let scoped: ReturnType<typeof sequelizeWithTenantScope>;

beforeAll(async () => {
  admin = getPool();
  await admin.query(`DO $$ BEGIN
    CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;`);
  await admin.query(`DROP TABLE IF EXISTS public.sq_item`);
  await admin.query(`CREATE TABLE public.sq_item (id serial PRIMARY KEY, name text NOT NULL, tenant_id uuid)`);
  await admin.query(`ALTER TABLE public.sq_item ENABLE ROW LEVEL SECURITY`);
  await admin.query(`ALTER TABLE public.sq_item FORCE ROW LEVEL SECURITY`);
  await admin.query(
    `CREATE POLICY tenant_isolation ON public.sq_item
     USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)`,
  );
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
  await admin.query(`GRANT SELECT, INSERT ON public.sq_item TO ${APP_ROLE}`);
  await admin.query(`GRANT USAGE ON SEQUENCE public.sq_item_id_seq TO ${APP_ROLE}`);

  sequelize = new Sequelize(URL, { dialect: "postgres", logging: false, pool: { max: 2 } });
  sequelize.addHook("afterConnect", async (connection) => {
    await (connection as pg.Client).query(`SET ROLE ${APP_ROLE}`);
  });
  scoped = sequelizeWithTenantScope(sequelize as never, () => tenantId, admin);
});

beforeEach(async () => {
  tenantId = TENANT_A;
  await admin.query(`TRUNCATE public.sq_item`);
  await admin.query(
    `INSERT INTO public.sq_item (name, tenant_id) VALUES ('a-seed', $1), ('b-seed', $2)`,
    [TENANT_A, TENANT_B],
  );
});

afterAll(async () => {
  await sequelize.close();
  await admin.query(`DROP TABLE IF EXISTS public.sq_item`);
  await closePool();
});

const names = async (options: Record<string, unknown> = {}) =>
  ((await scoped.query("SELECT name FROM sq_item ORDER BY id", { type: QueryTypes.SELECT, ...options })) as {
    name: string;
  }[]).map((r) => r.name);
const insert = (name: string, options: Record<string, unknown> = {}) =>
  scoped.query("INSERT INTO sq_item (name, tenant_id) VALUES ($1, $2)", { bind: [name, tenantId], ...options });

describe("sequelizeWithTenantScope against real Postgres RLS", () => {
  it("reads only the current tenant's rows without a transaction", async () => {
    expect(await names()).toEqual(["a-seed"]);
  });

  it("a rollback of the caller's transaction removes the write", async () => {
    const transaction = await sequelize.transaction();
    await insert("a-new", { transaction });
    expect(await names({ transaction })).toEqual(["a-seed", "a-new"]);
    await transaction.rollback();

    expect(await names()).toEqual(["a-seed"]);
  });

  it("a commit of the caller's transaction keeps the write", async () => {
    await scoped.transaction(async (transaction) => {
      await insert("a-new", { transaction });
    });

    expect(await names()).toEqual(["a-seed", "a-new"]);
  });

  it("replaces a tenant that the caller's transaction already has", async () => {
    await sequelize.transaction(async (transaction) => {
      await sequelize.query("SELECT set_config('app.current_tenant_id', $1, true)", {
        bind: [TENANT_B],
        transaction,
      });
      expect(await names({ transaction })).toEqual(["a-seed"]);
    });
  });

  it("keeps each query on its own tenant when they share a connection at the same time", async () => {
    await sequelize.transaction(async (transaction) => {
      const savepoint = await sequelize.transaction({ transaction });
      const a = names({ transaction });
      tenantId = TENANT_B;
      const b = names({ transaction: savepoint });

      expect(await Promise.all([a, b])).toEqual([["a-seed"], ["b-seed"]]);
      await savepoint.commit();
    });
  });

  it("rejects a finished transaction, also with completesTransaction", async () => {
    const transaction = await sequelize.transaction();
    await transaction.commit();

    await expect(names({ transaction, completesTransaction: true })).rejects.toThrow(/commit has been called/);
  });
});
