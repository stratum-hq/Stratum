import pg from "pg";

/**
 * A minimal stand-in for a generated Prisma client, so that these tests need no
 * Prisma install and no generate step. It takes a driver adapter, as a Prisma 7
 * client does. prisma-versions.integration.test.ts runs the same helpers with
 * real Prisma 7 clients. It reproduces this connection behavior, which the
 * db-adapters Prisma integrations depend on:
 *
 *   - Model operations return lazy PrismaPromises. Awaited on their own they
 *     run on any free pooled connection, outside every transaction.
 *   - Interactive `$transaction(fn)` holds one connection for the callback.
 *     Only operations issued through `tx` run on it.
 *   - Inside a `$extends({ query: { $allOperations } })` hook, `query(args)`
 *     re-dispatches the operation with the ORIGINAL call's params, so it does
 *     not inherit an interactive `tx`.
 *   - Batch `$transaction([p1, p2])` runs every PrismaPromise in order on one
 *     connection inside BEGIN / COMMIT, including those from `query(args)`.
 *   - Table names are schema-qualified with the driver adapter's `schema`
 *     option (default "public"), so `search_path` never routes them.
 *
 *   - A `client` extension replaces `$transaction` on the extended client, and
 *     an operation of the extended client starts only when it is awaited.
 *
 * It models a single `widget` model with `findMany` and `create`.
 */

type Runner = (client: pg.PoolClient) => Promise<unknown>;

class PrismaPromise<T> implements PromiseLike<T> {
  private started?: Promise<T>;
  constructor(
    private readonly pool: pg.Pool,
    readonly run: Runner,
  ) {}
  then<A = T, B = never>(
    ok?: ((v: T) => A | PromiseLike<A>) | null,
    fail?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    if (!this.started) {
      this.started = (async () => {
        const client = await this.pool.connect();
        try {
          return (await this.run(client)) as T;
        } finally {
          client.release();
        }
      })();
    }
    return this.started.then(ok, fail);
  }
}

interface WidgetRow {
  id: number;
  name: string;
  tenant_id: string | null;
}

type Operation = "findMany" | "create";
type AllOperationsHook = (params: {
  model: string;
  operation: Operation;
  args: unknown;
  query: (args: unknown) => PrismaPromise<unknown>;
}) => Promise<unknown>;

/** A driver adapter with the constructor of PrismaPg from @prisma/adapter-pg. */
export class StandInDriverAdapter {
  constructor(
    readonly config: { connectionString: string },
    readonly options: { schema?: string } = {},
  ) {}
}

export interface StandInOptions {
  adapter: StandInDriverAdapter;
  /** Role every pooled connection runs as, like connecting as that login role. */
  role?: string;
  /** Pool size, like Prisma's `connection_limit`. */
  connectionLimit?: number;
  /** Pool acquire timeout in ms, like Prisma's `pool_timeout`. */
  poolTimeoutMs?: number;
}

export class PrismaStandIn {
  readonly pool: pg.Pool;
  readonly schema: string;

  constructor(options: StandInOptions) {
    this.schema = options.adapter.options.schema ?? "public";
    this.pool = new pg.Pool({
      connectionString: options.adapter.config.connectionString,
      max: options.connectionLimit ?? 5,
      connectionTimeoutMillis: options.poolTimeoutMs ?? 10_000,
      // The connection starts with the role, so no query runs before the caller's.
      options: options.role ? `-c role=${options.role}` : undefined,
    });
  }

  private table(): string {
    return `"${this.schema}"."widget"`;
  }

  private op(operation: Operation, args: unknown): PrismaPromise<unknown> {
    const table = this.table();
    return new PrismaPromise(this.pool, async (client) => {
      if (operation === "findMany") {
        const r = await client.query<WidgetRow>(`SELECT * FROM ${table} ORDER BY id`);
        return r.rows;
      }
      const data = (args as { data: { name: string; tenant_id?: string } }).data;
      const r = await client.query<WidgetRow>(
        `INSERT INTO ${table} (name, tenant_id) VALUES ($1, $2) RETURNING *`,
        [data.name, data.tenant_id ?? null],
      );
      return r.rows[0];
    });
  }

  get widget() {
    return {
      findMany: (args?: unknown) => this.op("findMany", args),
      create: (args: unknown) => this.op("create", args),
    };
  }

  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): PrismaPromise<number> {
    const text = strings.reduce((acc, s, i) => acc + (i === 0 ? "" : `$${i}`) + s, "");
    return new PrismaPromise(this.pool, async (c) => (await c.query(text, values)).rowCount ?? 0);
  }

  $executeRawUnsafe(text: string, ...values: unknown[]): PrismaPromise<number> {
    return new PrismaPromise(this.pool, async (c) => (await c.query(text, values)).rowCount ?? 0);
  }

  async $transaction(arg: unknown): Promise<unknown> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let result: unknown;
      if (Array.isArray(arg)) {
        const out: unknown[] = [];
        for (const p of arg as PrismaPromise<unknown>[]) out.push(await p.run(client));
        result = out;
      } else {
        result = await (arg as (tx: unknown) => Promise<unknown>)(this.txView(client));
      }
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** A `tx` whose operations run eagerly on the interactive transaction's connection. */
  private txView(client: pg.PoolClient) {
    const onTx = <T>(p: PrismaPromise<T>) => p.run(client) as Promise<T>;
    return {
      widget: {
        findMany: (args?: unknown) => onTx(this.op("findMany", args)),
        create: (args: unknown) => onTx(this.op("create", args)),
      },
      $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => onTx(this.$executeRaw(s, ...v)),
      $executeRawUnsafe: (t: string, ...v: unknown[]) => onTx(this.$executeRawUnsafe(t, ...v)),
    };
  }

  $extends(extension: {
    client?: { $transaction?: (arg: unknown, options?: unknown) => Promise<unknown> };
    query: { $allOperations: AllOperationsHook };
  }) {
    const hook = extension.query.$allOperations;
    // Lazy, like a PrismaPromise: the array form of $transaction starts it.
    const dispatch = (operation: Operation) => (args: unknown): PromiseLike<unknown> => {
      let started: Promise<unknown> | undefined;
      return {
        then: (ok, fail) =>
          (started ??= hook({ model: "Widget", operation, args, query: (a) => this.op(operation, a) })).then(ok, fail),
      };
    };
    return {
      widget: { findMany: dispatch("findMany"), create: dispatch("create") },
      $transaction: extension.client?.$transaction ?? ((arg: unknown) => this.$transaction(arg)),
      $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => this.$executeRaw(s, ...v),
      $executeRawUnsafe: (t: string, ...v: unknown[]) => this.$executeRawUnsafe(t, ...v),
      $extends: (e: { query: { $allOperations: AllOperationsHook } }) => this.$extends(e),
      $connect: async () => {},
      $disconnect: () => this.$disconnect(),
    };
  }

  async $connect(): Promise<void> {}

  async $disconnect(): Promise<void> {
    await this.pool.end();
  }
}
