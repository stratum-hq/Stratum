export { BaseAdapter } from "./base-adapter.js";

export { RawAdapter, createTenantPool } from "./adapters/raw.js";
export type { TenantPool } from "./adapters/raw.js";
export { PrismaAdapter, withTenant as prismaWithTenant } from "./adapters/prisma.js";
export {
  SchemaRawAdapter,
  createSchemaTenantPool,
} from "./adapters/schema-raw.js";
export type { SchemaAdapterOptions, SchemaTenantPool } from "./adapters/schema-raw.js";
export {
  SchemaPrismaAdapter,
  withSchemaTenant,
} from "./adapters/schema-prisma.js";
export type {
  PrismaDriverAdapterClass,
  PrismaDriverAdapterOptions,
} from "./adapters/prisma-driver-adapter.js";

export {
  createPolicy,
  dropPolicy,
  enableRLS,
  disableRLS,
  isRLSEnabled,
} from "./rls/manager.js";
export type { CreatePolicyOptions } from "./rls/manager.js";
export {
  tablePolicyIssues,
  tablePolicyWarnings,
  permissivePolicyIssue,
  isControlPlanePolicy,
  DEFAULT_CONTROL_ROLE,
} from "./rls/policy-check.js";
export type { PolicyRow } from "./rls/policy-check.js";

export {
  setTenantContext,
  resetTenantContext,
  withTenantContext,
  withRlsBypass,
  getCurrentTenantId,
} from "./rls/session.js";
export type { TenantScope, TenantContextOptions } from "./rls/session.js";

export {
  createSchema,
  dropSchema,
  schemaExists,
  listTenantSchemas,
  replicateTableToSchema,
  tenantSchemaName,
} from "./schema/manager.js";

export {
  setSchemaSearchPath,
  resetSearchPath,
  getCurrentSearchPath,
} from "./schema/session.js";

export {
  addTenantColumn,
  enableRLS as enableRLSForMigration,
  createIsolationPolicy,
  migrateTable,
} from "./migration-helpers.js";

// DB_PER_TENANT isolation
export {
  getDatabaseName,
  databaseExists,
  createDatabase,
  dropDatabase,
} from "./database/manager.js";

export { DatabasePoolManager } from "./database/pool-manager.js";
export type { DatabasePoolManagerOptions } from "./database/pool-manager.js";

export { DatabaseRawAdapter } from "./adapters/database-raw.js";
export { DatabasePrismaAdapter } from "./adapters/database-prisma.js";
export { SequelizeAdapter, withTenantScope as sequelizeWithTenantScope } from "./adapters/sequelize.js";
export {
  DrizzleAdapter,
  withTenant as drizzleWithTenant,
  withTenantScope as drizzleWithTenantScope,
} from "./adapters/drizzle.js";
export type { DrizzleLike } from "./adapters/drizzle.js";
