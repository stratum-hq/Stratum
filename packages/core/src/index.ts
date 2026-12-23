// Consent types
export {
  ConsentPurpose,
  ConsentRecordSchema,
  GrantConsentInputSchema,
  type ConsentRecord,
  type GrantConsentInput,
} from "./types/consent.js";

// API Key types
export {
  API_KEY_SCOPES,
  ApiKeyScopeSchema,
  type ApiKeyScope,
} from "./types/api-key.js";
export { scopeSatisfies } from "./utils/scopes.js";

// Audit types
export {
  AuditEntrySchema,
  AuditLogQuerySchema,
  RecordAuditEventInputSchema,
  type AuditContext,
  type AuditEntry,
  type AuditLogQuery,
  type RecordAuditEventInput,
} from "./types/audit.js";

// Usage metering types
export {
  RecordUsageInputSchema,
  UsageEventSchema,
  UsageAggregateQuerySchema,
  type RecordUsageInput,
  type UsageEvent,
  type UsageAggregate,
  type UsageAggregateQuery,
} from "./types/usage.js";

// Webhook types
export {
  TenantEvent,
  WebhookSchema,
  CreateWebhookInputSchema,
  UpdateWebhookInputSchema,
  WebhookEventSchema,
  WebhookDeliveryStatus,
  WebhookDeliverySchema,
  type Webhook,
  type CreateWebhookInput,
  type UpdateWebhookInput,
  type WebhookEvent,
  type WebhookDelivery,
  type ListWebhookEventsQuery,
} from "./types/webhook.js";

// Region types
export {
  RegionStatus,
  RegionSchema,
  CreateRegionInputSchema,
  UpdateRegionInputSchema,
  MigrateRegionInputSchema,
  type Region,
  type CreateRegionInput,
  type UpdateRegionInput,
  type MigrateRegionInput,
} from "./types/region.js";

// Types
export {
  IsolationStrategy,
  TenantStatus,
  TenantNodeSchema,
  CreateTenantInputSchema,
  UpdateTenantInputSchema,
  MoveTenantInputSchema,
  type TenantNode,
  type CreateTenantInput,
  type UpdateTenantInput,
  type MoveTenantInput,
  type TenantContext,
  type ResolvedTenantContext,
  type ResolvedPermission,
} from "./types/tenant.js";

export {
  PermissionMode,
  RevocationMode,
  PermissionPolicySchema,
  CreatePermissionInputSchema,
  UpdatePermissionInputSchema,
  type PermissionPolicy,
  type CreatePermissionInput,
  type UpdatePermissionInput,
} from "./types/permission.js";

export {
  ConfigEntrySchema,
  SetConfigInputSchema,
  type ConfigEntry,
  type SetConfigInput,
  type BatchSetConfigEntry,
  type ResolvedConfigEntry,
  type ResolveConfigOptions,
  type ResolvedConfig,
  type BatchSetConfigKeyResult,
  type BatchSetConfigResult,
  type ConfigDiffEntry,
  type ConfigDiffItem,
  type ConfigDiffTenantInfo,
  type ConfigDiff,
  type DriftStatus,
  type DriftDetail,
  type DriftResult,
  type BatchDriftResult,
} from "./types/config.js";

export {
  SUPPORTED_ISOLATION_STRATEGIES,
  SUPPORTED_ISOLATION_STRATEGIES_V1,
  isSupportedIsolationStrategy,
} from "./types/isolation.js";

// Utilities
export {
  parseAncestryPath,
  buildAncestryPath,
  getDepth,
  isAncestorOf,
  isDescendantOf,
  getParentPath,
  appendToPath,
  getAncestorIds,
  getSelfId,
} from "./utils/ancestry.js";

export {
  SLUG_REGEX,
  SlugSchema,
  UUIDSchema,
  PaginationSchema,
  validateSlug,
  isValidSlug,
  type PaginationInput,
  type PaginatedResult,
} from "./utils/validation.js";

// Tenant domain types
export { TenantDomainNameSchema, type TenantDomain } from "./types/tenant-domain.js";

// ABAC types
export {
  CreateAbacPolicyInputSchema,
  AbacEvaluationRequestSchema,
  type AbacOperator,
  type AbacCondition,
  type AbacPolicy,
  type CreateAbacPolicyInput,
  type AbacEvaluationRequest,
  type AbacEvaluationResult,
  type ResolvedAbacPolicy,
} from "./types/abac.js";

// Errors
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
} from "./utils/errors.js";

// Constants
export {
  MAX_SLUG_LENGTH,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  API_KEY_PREFIX,
  API_KEY_BYTES,
  TENANT_HEADER,
} from "./constants.js";

// Deprecation warnings
export { warnDeprecated, warnUnsupportedNode } from "./utils/warnings.js";
