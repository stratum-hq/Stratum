import { validateSlug } from "@stratum-hq/core";
import { tenantSchemaName, validateSchemaName } from "../schema/manager.js";
import {
  assertClientClass,
  newPrismaClient,
  withSearchPath,
  type PrismaDriverAdapterClientClass,
  type PrismaDriverAdapterOptions,
} from "./prisma-driver-adapter.js";

// Minimal interface for Prisma client operations used here.
// Using a structural type avoids a hard runtime dependency on @prisma/client.
// The adapter calls only `$disconnect`, so the interface holds only that member.
interface PrismaClientLike {
  $disconnect(): Promise<void>;
}

/**
 * Prisma adapter for SCHEMA_PER_TENANT isolation.
 *
 * Prisma schema-qualifies every table with the schema of its connection
 * settings, so `search_path` cannot route its queries. Each tenant therefore
 * gets its own Prisma client whose connection settings name the tenant's
 * schema. Clients are cached per tenant slug, least recently used first out.
 *
 * Each statement of a tenant client runs with `search_path` set to the tenant's
 * schema, and then the `extraSearchPath` schemas, so raw SQL uses the tenant
 * schema. See {@link withSearchPath}.
 *
 * Give the Prisma 7 client class and the driver adapter class. The adapter
 * passes the tenant's schema to the driver adapter:
 *   import { PrismaPg } from '@prisma/adapter-pg';
 *   const adapter = new SchemaPrismaAdapter(PrismaClient, baseUrl, { driverAdapter: PrismaPg });
 *   const prisma = adapter.getClient('acme_corp');
 *   const rows = await prisma.someModel.findMany();
 */
export class SchemaPrismaAdapter<C extends PrismaClientLike = PrismaClientLike, A = unknown> {
  private readonly clients: Map<string, C> = new Map();
  private readonly maxClients: number;
  private readonly createClient: (schemaName: string) => C;

  constructor(
    PrismaClient: PrismaDriverAdapterClientClass<C, A>,
    baseDatasourceUrl: string,
    options: PrismaDriverAdapterOptions<A>,
  ) {
    assertClientClass("SchemaPrismaAdapter", PrismaClient, options);
    const { driverAdapter: DriverAdapter, maxClients = 50 } = options;
    this.maxClients = maxClients;
    // Validate up front so a bad entry fails at construction, not per query.
    const extra = (options.extraSearchPath ?? []).map(validateSchemaName);
    this.createClient = (schemaName) => {
      const adapter = new DriverAdapter({ connectionString: baseDatasourceUrl }, { schema: schemaName });
      return newPrismaClient(PrismaClient, withSearchPath(adapter, schemaName, extra));
    };
  }

  /** Returns a Prisma client bound to the tenant's schema. */
  getClient(tenantSlug: string): C {
    const schemaName = tenantSchemaName(validateSlug(tenantSlug));
    const existing = this.clients.get(schemaName);
    if (existing) {
      this.clients.delete(schemaName);
      this.clients.set(schemaName, existing);
      return existing;
    }

    if (this.clients.size >= this.maxClients) {
      const [oldestKey, oldest] = this.clients.entries().next().value as [string, C];
      this.clients.delete(oldestKey);
      void oldest.$disconnect().catch(() => {});
    }

    const client = this.createClient(schemaName);
    this.clients.set(schemaName, client);
    return client;
  }

  /** Disconnects all cached Prisma clients. Call during application shutdown. */
  async disconnectAll(): Promise<void> {
    const clients = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.all(clients.map((client) => client.$disconnect()));
  }
}
