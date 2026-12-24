import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { DataTypes, QueryTypes, Sequelize, type Model, type ModelStatic, type Transaction } from "sequelize";
import { ROLE_PREFIX, dropTestRole, urlFor } from "./helpers/role-model.js";
import { loadSequelizeGuide, type SequelizeGuide } from "./helpers/sequelize-guide.js";

/**
 * The Sequelize code of the migration guide with a real Sequelize client against
 * real PostgreSQL. The client logs in as a role that is not a superuser and has
 * no BYPASSRLS, so row-level security limits each of its queries.
 */

const APP_ROLE = `${ROLE_PREFIX}sequelize_app`;
const PASSWORD = "sequelize_pw";
const SCHEMA = "sequelize_guide";
const TENANT_A = "0a0a0a0a-0000-4000-8000-0000000000ea";
const TENANT_B = "0b0b0b0b-0000-4000-8000-0000000000eb";

let admin: pg.Client;
let sequelize: Sequelize;
let Note: ModelStatic<Model>;
let guide: SequelizeGuide;

/** The methods of a `cls-hooked` namespace that Sequelize calls, on `AsyncLocalStorage`. */
function namespace() {
  const storage = new AsyncLocalStorage<Record<string, unknown>>();
  return {
    bind: <T>(fn: T) => fn,
    run: (fn: (context: Record<string, unknown>) => unknown) => {
      const context = {};
      storage.run(context, () => fn(context));
    },
    get: (key: string) => storage.getStore()?.[key],
    set: (key: string, value: unknown) => {
      const store = storage.getStore();
      if (store) store[key] = value;
    },
  };
}

async function dropFixtures(): Promise<void> {
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await dropTestRole(admin, APP_ROLE);
}

beforeAll(async () => {
  guide = await loadSequelizeGuide();
  admin = new pg.Client({ connectionString: urlFor({}) });
  await admin.connect();
  await dropFixtures();
  await admin.query(`CREATE ROLE "${APP_ROLE}" LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`
    CREATE SCHEMA ${SCHEMA};
    CREATE TABLE ${SCHEMA}.notes (id serial PRIMARY KEY, tenant_id uuid NOT NULL, body text NOT NULL);
    ALTER TABLE ${SCHEMA}.notes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${SCHEMA}.notes FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON ${SCHEMA}.notes
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
    GRANT USAGE ON SCHEMA ${SCHEMA} TO "${APP_ROLE}";
    GRANT SELECT, INSERT, UPDATE, DELETE ON ${SCHEMA}.notes TO "${APP_ROLE}";
    GRANT USAGE ON SEQUENCE ${SCHEMA}.notes_id_seq TO "${APP_ROLE}";
    ALTER ROLE "${APP_ROLE}" SET search_path = ${SCHEMA};
  `);

  // Two connections make the transactions share them.
  sequelize = new Sequelize(urlFor({ user: APP_ROLE, password: PASSWORD }), {
    dialect: "postgres",
    logging: false,
    pool: { max: 2 },
  });
  Note = sequelize.define(
    "Note",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      tenantId: { type: DataTypes.UUID, allowNull: false },
      body: { type: DataTypes.TEXT, allowNull: false },
    },
    { tableName: "notes", underscored: true, timestamps: false },
  );
});

beforeEach(async () => {
  await admin.query(`TRUNCATE ${SCHEMA}.notes`);
  await admin.query(`INSERT INTO ${SCHEMA}.notes (body, tenant_id) VALUES ('a-seed', $1), ('b-seed', $2)`, [
    TENANT_A,
    TENANT_B,
  ]);
});

afterAll(async () => {
  await sequelize?.close();
  await dropFixtures();
  await admin?.end();
});

const bodies = (notes: Model[]) => notes.map((n) => n.get("body")).sort();
const rawBodies = async (transaction?: Transaction) =>
  (
    await sequelize.query<{ body: string }>("SELECT body FROM notes ORDER BY id", {
      type: QueryTypes.SELECT,
      transaction,
    })
  ).map((r) => r.body);
/** Every row of the table, as the superuser reads it. */
const stored = async () =>
  (await admin.query<{ body: string }>(`SELECT body FROM ${SCHEMA}.notes ORDER BY body`)).rows.map((r) => r.body);
const asTenant = <T>(tenantId: string, fn: (transaction: Transaction) => Promise<T>) =>
  guide.withTenantScope(sequelize, tenantId, fn);

describe("the Sequelize pattern of the migration guide", () => {
  it("runs on a login that row-level security limits", async () => {
    const [login] = await sequelize.query(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
      { type: QueryTypes.SELECT },
    );
    expect(login).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("creates and reads the rows of one tenant in the example of the guide", async () => {
    const result = await guide.addNote(sequelize, Note, TENANT_A, "a-new");

    expect(bodies(result.notes)).toEqual(["a-new", "a-seed"]);
    expect(result.count).toBe(2);
    expect(await stored()).toEqual(["a-new", "a-seed", "b-seed"]);
  });

  it("removes a write when the callback throws", async () => {
    await expect(
      asTenant(TENANT_A, async (transaction) => {
        await Note.create({ tenantId: TENANT_A, body: "a-new" }, { transaction });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    expect(await stored()).toEqual(["a-seed", "b-seed"]);
  });

  it("keeps each of many concurrent transactions on its own tenant", async () => {
    const tenants = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? TENANT_A : TENANT_B));
    const seen = await Promise.all(
      tenants.map((tenantId) =>
        asTenant(tenantId, async (transaction) => ({
          raw: await rawBodies(transaction),
          model: bodies(await Note.findAll({ transaction })),
        })),
      ),
    );

    expect(seen).toEqual(
      tenants.map((t) => {
        const own = [t === TENANT_A ? "a-seed" : "b-seed"];
        return { raw: own, model: own };
      }),
    );
  });

  it("limits the model methods that get the transaction to the tenant", async () => {
    await asTenant(TENANT_A, async (transaction) => {
      expect(await Note.count({ transaction })).toBe(1);
      expect(await Note.update({ body: "a-changed" }, { where: {}, transaction })).toEqual([1]);
      expect(await Note.destroy({ where: { body: "b-seed" }, transaction })).toBe(0);
    });
    await expect(
      asTenant(TENANT_A, (transaction) => Note.create({ tenantId: TENANT_B, body: "forged" }, { transaction })),
    ).rejects.toThrow(/row-level security/i);

    expect(await stored()).toEqual(["a-changed", "b-seed"]);
  });

  it("returns no row to a query without the transaction, also inside the callback", async () => {
    await asTenant(TENANT_A, async () => {
      expect(await rawBodies()).toEqual([]);
    });
    // Both connections of the pool ran a tenant transaction before this query.
    await Promise.all([TENANT_A, TENANT_B].map((t) => asTenant(t, (transaction) => rawBodies(transaction))));

    expect(await rawBodies()).toEqual([]);
  });

  it("gives no tenant to a model method without the transaction", async () => {
    await asTenant(TENANT_A, async () => {
      expect(await Note.findAll()).toEqual([]);
      expect(await Note.count()).toBe(0);
      expect(await Note.update({ body: "changed" }, { where: {} })).toEqual([0]);
      expect(await Note.destroy({ where: {} })).toBe(0);
      await expect(Note.create({ tenantId: TENANT_A, body: "outside" })).rejects.toThrow(/row-level security/i);
    });

    expect(await stored()).toEqual(["a-seed", "b-seed"]);
  });

  it("changes no row when an instance method gets no transaction", async () => {
    const [note] = await asTenant(TENANT_A, (transaction) => Note.findAll({ transaction }));

    await note.set("body", "changed").save().catch(() => {});
    await note.destroy().catch(() => {});

    expect(await stored()).toEqual(["a-seed", "b-seed"]);
  });

  it.each<[string, (transaction: Transaction) => Promise<unknown>]>([
    ["Note.truncate()", (transaction: Transaction) => Note.truncate({ transaction })],
    ["Note.destroy({ truncate: true })", (transaction: Transaction) => Note.destroy({ truncate: true, transaction })],
  ])("denies %s to a login without the TRUNCATE privilege", async (_call, run) => {
    await expect(asTenant(TENANT_A, run)).rejects.toThrow(/permission denied/);

    expect(await stored()).toEqual(["a-seed", "b-seed"]);
  });

  it("gets the transaction without the option when the application calls Sequelize.useCLS", async () => {
    // Sequelize keeps the namespace on its class, so the test removes it again.
    const global = Sequelize as unknown as { _cls?: unknown };
    const before = global._cls;
    Sequelize.useCLS(namespace());
    try {
      await asTenant(TENANT_A, async () => {
        expect(await rawBodies()).toEqual(["a-seed"]);
        expect(bodies(await Note.findAll())).toEqual(["a-seed"]);
      });
    } finally {
      global._cls = before;
    }
  });

  it("rejects a query on a transaction that is finished", async () => {
    const finished = await asTenant(TENANT_A, async (transaction) => transaction);

    await expect(rawBodies(finished)).rejects.toThrow(/commit has been called/);
  });

  it("rejects an empty tenant ID before a transaction starts", async () => {
    let called = false;

    await expect(
      asTenant("", async () => {
        called = true;
      }),
    ).rejects.toThrow("A tenant ID is required.");
    expect(called).toBe(false);
  });
});
