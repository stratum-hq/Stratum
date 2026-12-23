import { warnUnsupportedNode } from "@stratum-hq/core";

warnUnsupportedNode();

export { Stratum, type StratumOptions } from "./stratum.js";
export { migrate, is20Schema, type MigrateOptions } from "./migrate.js";
export {
  migrateAllSchemas,
  type MigrateSchemasOptions,
  type MigrateSchemasResult,
} from "./migrate-schemas.js";
export { STRATUM_TABLES } from "./stratum-tables.js";
export { STRATUM_CONTROL_ROLE } from "./migration-sql.js";
export { PINNED_SEARCH_PATH, pinnedQuery, schemaOfTable, withPinnedSearchPath } from "./pinned-query.js";
export {
  policyDifferences,
  stratumPolicyDrift,
  STRATUM_RLS_TABLES,
  type PolicyDifference,
  type PolicyDriftOptions,
} from "./stratum-policies.js";
export {
  adminLoginIssues,
  bootstrapRolesSql,
  inspectRoleModel,
  APP_READ_TABLES,
  type BootstrapRolesOptions,
  type RoleModelReport,
  type InspectRoleModelOptions,
} from "./role-model.js";
export {
  ancestryLtreeDependents,
  changedLegacyPolicies,
  controlRoleBlockers,
  controlRoleProblems,
  integrityProblems,
  legacyBypassReferences,
  legacySwitchOn,
  membershipRevokes,
  migrationNames,
  missingObjects,
  ownerStatements,
  readsEveryRow,
  stratumSchemas,
} from "./readiness.js";
export { MIGRATIONS_1X, RENAMED_MIGRATION_NAMES } from "./migration-names.js";
export { withClient, withTransaction } from "./pool-helpers.js";
export {
  runScopedJob,
  type ScopedJobFn,
  type RunScopedJobOptions,
} from "./scoped-job.js";
export {
  verifyWebhookSignature,
  signWebhookPayload,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  type VerifyWebhookOptions,
} from "./webhook-signature.js";
export { traced, getTracer, isTracingEnabled } from "./telemetry.js";

// Re-export core error classes as runtime VALUES (not `export type`) so consumers
// can branch with `instanceof` instead of matching error-message substrings. A
// type-only re-export would erase these at compile time and break instanceof.
export {
  ErrorCode,
  StratumError,
  TenantNotFoundError,
  TenantAlreadyExistsError,
  TenantHasChildrenError,
  TenantCycleDetectedError,
  TenantArchivedError,
  TenantSuspendedError,
  TenantPendingError,
  TenantProvisioningError,
  InvalidTenantStateError,
  TenantContextNotFoundError,
  IsolationViolationError,
  IsolationStrategyUnsupportedError,
  PermissionLockedError,
  PermissionNotFoundError,
  PermissionAlreadyExistsError,
  PermissionRevocationDeniedError,
  ConfigLockedError,
  ConfigNotFoundError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  RegionAlreadyExistsError,
  RegionInUseError,
  RegionNotActiveError,
  WebhookNotFoundError,
  WebhookDeliveryError,
  WebhookUrlValidationError,
  RegionNotFoundError,
  AbacPolicyNotFoundError,
  InvalidAbacOperatorError,
  AbacPolicyLockedError,
  DecryptionError,
  TenantDomainConflictError,
  TenantDomainNotFoundError,
} from "@stratum-hq/core";

// Re-export core types for convenience
export type {
  TenantNode,
  TenantContext,
  CreateTenantInput,
  UpdateTenantInput,
  MoveTenantInput,
  PaginationInput,
  PaginatedResult,
  ConfigEntry,
  SetConfigInput,
  BatchSetConfigEntry,
  ResolvedConfigEntry,
  ResolveConfigOptions,
  ResolvedConfig,
  PermissionPolicy,
  CreatePermissionInput,
  UpdatePermissionInput,
  ResolvedPermission,
  TenantDomain,
} from "@stratum-hq/core";

export { RateLimiter, MemoryRateLimitStore } from "./services/rate-limit-service.js";
export type {
  RateLimit,
  RateLimitResult,
  RateLimitState,
  RateLimitStore,
  RateLimitResolver,
  RateLimiterOptions,
} from "./services/rate-limit-service.js";

export type {
  ApiKeyRecord,
  CreatedApiKey,
  ValidatedApiKey,
  CreateApiKeyOptions,
  ValidateApiKeyOptions,
} from "./services/api-key-service.js";
export type { BatchCreateResult } from "./services/tenant-service.js";
export type { KeyRotationResult, KeyRotationSalts, KeyRotationUnreadableRow } from "./services/key-rotation-service.js";
export type { DeliveryStats } from "./services/event-service.js";
export type { Role, CreateRoleInput, UpdateRoleInput } from "./services/role-service.js";

// Re-export audit types for convenience
export type { AuditContext, AuditEntry, AuditLogQuery, RecordAuditEventInput } from "@stratum-hq/core";

// Re-export usage-metering types for convenience
export type {
  RecordUsageInput,
  UsageEvent,
  UsageAggregate,
  UsageAggregateQuery,
} from "@stratum-hq/core";

export { defaultLogger, noopLogger } from "./logger.js";
export type { StratumLogger } from "./logger.js";
