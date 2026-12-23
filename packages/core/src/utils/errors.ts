export enum ErrorCode {
  ABAC_POLICY_NOT_FOUND = "ABAC_POLICY_NOT_FOUND",
  ABAC_POLICY_LOCKED = "ABAC_POLICY_LOCKED",
  INVALID_ABAC_OPERATOR = "INVALID_ABAC_OPERATOR",
  TENANT_NOT_FOUND = "TENANT_NOT_FOUND",
  TENANT_ALREADY_EXISTS = "TENANT_ALREADY_EXISTS",
  TENANT_HAS_CHILDREN = "TENANT_HAS_CHILDREN",
  TENANT_CYCLE_DETECTED = "TENANT_CYCLE_DETECTED",
  TENANT_ARCHIVED = "TENANT_ARCHIVED",
  TENANT_SUSPENDED = "TENANT_SUSPENDED",
  TENANT_PENDING = "TENANT_PENDING",
  TENANT_PROVISIONING_FAILED = "TENANT_PROVISIONING_FAILED",
  TENANT_INVALID_STATE = "TENANT_INVALID_STATE",
  TENANT_CONTEXT_NOT_FOUND = "TENANT_CONTEXT_NOT_FOUND",
  ISOLATION_VIOLATION = "ISOLATION_VIOLATION",
  ISOLATION_STRATEGY_UNSUPPORTED = "ISOLATION_STRATEGY_UNSUPPORTED",
  PERMISSION_LOCKED = "PERMISSION_LOCKED",
  PERMISSION_NOT_FOUND = "PERMISSION_NOT_FOUND",
  PERMISSION_ALREADY_EXISTS = "PERMISSION_ALREADY_EXISTS",
  PERMISSION_REVOCATION_DENIED = "PERMISSION_REVOCATION_DENIED",
  CONFIG_LOCKED = "CONFIG_LOCKED",
  CONFIG_NOT_FOUND = "CONFIG_NOT_FOUND",
  VALIDATION_ERROR = "VALIDATION_ERROR",
  UNAUTHORIZED = "UNAUTHORIZED",
  FORBIDDEN = "FORBIDDEN",
  REGION_ALREADY_EXISTS = "REGION_ALREADY_EXISTS",
  REGION_IN_USE = "REGION_IN_USE",
  REGION_NOT_ACTIVE = "REGION_NOT_ACTIVE",
  WEBHOOK_NOT_FOUND = "WEBHOOK_NOT_FOUND",
  WEBHOOK_DELIVERY_FAILED = "WEBHOOK_DELIVERY_FAILED",
  WEBHOOK_URL_INVALID = "WEBHOOK_URL_INVALID",
  REGION_NOT_FOUND = "REGION_NOT_FOUND",
  DECRYPTION_FAILED = "DECRYPTION_FAILED",
  TENANT_DOMAIN_CONFLICT = "TENANT_DOMAIN_CONFLICT",
  TENANT_DOMAIN_NOT_FOUND = "TENANT_DOMAIN_NOT_FOUND",
}

export class StratumError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode: number = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "StratumError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export class TenantNotFoundError extends StratumError {
  constructor(tenantId: string) {
    super(
      ErrorCode.TENANT_NOT_FOUND,
      `Tenant not found: ${tenantId}`,
      404,
    );
    this.name = "TenantNotFoundError";
  }
}

export class TenantAlreadyExistsError extends StratumError {
  constructor(slug: string) {
    super(
      ErrorCode.TENANT_ALREADY_EXISTS,
      `Tenant with slug '${slug}' already exists`,
      409,
    );
    this.name = "TenantAlreadyExistsError";
  }
}

export class TenantHasChildrenError extends StratumError {
  /** `action` names the blocked transition. */
  constructor(tenantId: string, action: "archive" | "suspend" = "archive") {
    super(
      ErrorCode.TENANT_HAS_CHILDREN,
      action === "suspend"
        ? `Cannot suspend tenant ${tenantId}: it has active children. Suspend or archive its children first.`
        : `Cannot archive tenant ${tenantId}: it has active children. Archive children first.`,
      409,
    );
    this.name = "TenantHasChildrenError";
  }
}

export class TenantCycleDetectedError extends StratumError {
  constructor(tenantId: string, newParentId: string) {
    super(
      ErrorCode.TENANT_CYCLE_DETECTED,
      `Moving tenant ${tenantId} under ${newParentId} would create a cycle`,
      409,
    );
    this.name = "TenantCycleDetectedError";
  }
}

export class TenantArchivedError extends StratumError {
  constructor(tenantId: string) {
    super(
      ErrorCode.TENANT_ARCHIVED,
      `Tenant ${tenantId} is archived`,
      410,
    );
    this.name = "TenantArchivedError";
  }
}

export class TenantSuspendedError extends StratumError {
  constructor(tenantId: string) {
    super(
      ErrorCode.TENANT_SUSPENDED,
      `Tenant ${tenantId} is suspended`,
      403,
      { tenant_id: tenantId },
    );
    this.name = "TenantSuspendedError";
  }
}

/**
 * Raised when a tenant is used before its isolated storage has been
 * provisioned and it has been activated.
 */
export class TenantPendingError extends StratumError {
  constructor(tenantId: string) {
    super(
      ErrorCode.TENANT_PENDING,
      `Tenant ${tenantId} is pending provisioning`,
      409,
      { tenant_id: tenantId },
    );
    this.name = "TenantPendingError";
  }
}

/**
 * Raised when a new tenant with its own schema or database could not be made
 * ready. The tenant is left `pending`; purge it to remove it, then create it
 * again.
 *
 * `details.stage` names the step that failed. At `"provisioning"` no storage
 * was created. At `"activation"` the storage was created and then removed
 * again; `details.storage_removed` is `false` if that removal also failed, and
 * an operator must drop the storage by hand.
 */
export class TenantProvisioningError extends StratumError {
  constructor(
    tenantId: string,
    failure: { stage: "provisioning" } | { stage: "activation"; storageRemoved: boolean } = { stage: "provisioning" },
  ) {
    super(
      ErrorCode.TENANT_PROVISIONING_FAILED,
      failure.stage === "provisioning"
        ? `Storage provisioning failed for tenant ${tenantId}; the tenant was left pending`
        : `Activation failed for tenant ${tenantId}; ${
            failure.storageRemoved
              ? "its provisioned storage was removed"
              : "its provisioned storage could not be removed"
          } and the tenant was left pending`,
      500,
      failure.stage === "provisioning"
        ? { tenant_id: tenantId, status: "pending", stage: "provisioning" }
        : { tenant_id: tenantId, status: "pending", stage: "activation", storage_removed: failure.storageRemoved },
    );
    this.name = "TenantProvisioningError";
  }
}

/**
 * Raised when a lifecycle transition is not allowed from a tenant's current
 * state, for example suspending a tenant that is not active or resuming one
 * that is already active. The state machine is strict rather than idempotent so
 * callers see an explicit rejection instead of a silent no-op.
 */
export class InvalidTenantStateError extends StratumError {
  constructor(tenantId: string, from: string, operation: string, allowedFrom: string[]) {
    super(
      ErrorCode.TENANT_INVALID_STATE,
      `Cannot ${operation} tenant ${tenantId}: current state is '${from}', expected one of [${allowedFrom.join(", ")}]`,
      409,
      { tenant_id: tenantId, from, operation, allowed_from: allowedFrom },
    );
    this.name = "InvalidTenantStateError";
  }
}

export class TenantContextNotFoundError extends StratumError {
  constructor() {
    super(
      ErrorCode.TENANT_CONTEXT_NOT_FOUND,
      "getTenantContext() called outside of a request context. Ensure Stratum middleware is installed and the call is within a request handler.",
      500,
    );
    this.name = "TenantContextNotFoundError";
  }
}

export class IsolationViolationError extends StratumError {
  constructor(message: string) {
    super(ErrorCode.ISOLATION_VIOLATION, message, 403);
    this.name = "IsolationViolationError";
  }
}

export class IsolationStrategyUnsupportedError extends StratumError {
  constructor(strategy: string) {
    super(
      ErrorCode.ISOLATION_STRATEGY_UNSUPPORTED,
      `Isolation strategy '${strategy}' is not supported in v1. Only SHARED_RLS is available.`,
      400,
    );
    this.name = "IsolationStrategyUnsupportedError";
  }
}

export class PermissionLockedError extends StratumError {
  constructor(key: string, sourceTenantId: string) {
    super(
      ErrorCode.PERMISSION_LOCKED,
      `Permission '${key}' is LOCKED by tenant ${sourceTenantId} and cannot be overridden`,
      403,
      { key, source_tenant_id: sourceTenantId },
    );
    this.name = "PermissionLockedError";
  }
}

export class PermissionNotFoundError extends StratumError {
  constructor(policyId: string) {
    super(
      ErrorCode.PERMISSION_NOT_FOUND,
      `Permission policy not found: ${policyId}`,
      404,
    );
    this.name = "PermissionNotFoundError";
  }
}

export class PermissionAlreadyExistsError extends StratumError {
  constructor(tenantId: string, key: string) {
    super(
      ErrorCode.PERMISSION_ALREADY_EXISTS,
      `Permission '${key}' already exists for tenant ${tenantId}`,
      409,
    );
    this.name = "PermissionAlreadyExistsError";
  }
}

export class PermissionRevocationDeniedError extends StratumError {
  constructor(key: string) {
    super(
      ErrorCode.PERMISSION_REVOCATION_DENIED,
      `Permission '${key}' has PERMANENT revocation mode and cannot be revoked`,
      403,
    );
    this.name = "PermissionRevocationDeniedError";
  }
}

export class ConfigLockedError extends StratumError {
  constructor(key: string, sourceTenantId: string) {
    super(
      ErrorCode.CONFIG_LOCKED,
      `Config '${key}' is locked by tenant ${sourceTenantId} and cannot be overridden`,
      403,
      { key, source_tenant_id: sourceTenantId },
    );
    this.name = "ConfigLockedError";
  }
}

export class ConfigNotFoundError extends StratumError {
  constructor(tenantId: string, key: string) {
    super(
      ErrorCode.CONFIG_NOT_FOUND,
      `Config key '${key}' not found for tenant ${tenantId}`,
      404,
    );
    this.name = "ConfigNotFoundError";
  }
}

export class ValidationError extends StratumError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(ErrorCode.VALIDATION_ERROR, message, 400, details);
    this.name = "ValidationError";
  }
}

export class UnauthorizedError extends StratumError {
  constructor(message: string = "Authentication required") {
    super(ErrorCode.UNAUTHORIZED, message, 401);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends StratumError {
  constructor(message: string = "Access denied") {
    super(ErrorCode.FORBIDDEN, message, 403);
    this.name = "ForbiddenError";
  }
}

export class RegionAlreadyExistsError extends StratumError {
  constructor(slug: string) {
    super(
      ErrorCode.REGION_ALREADY_EXISTS,
      `Region with slug '${slug}' already exists`,
      409,
    );
    this.name = "RegionAlreadyExistsError";
  }
}

/**
 * Raised when a region cannot be deleted because tenants, in any status, are
 * still assigned to it.
 */
export class RegionInUseError extends StratumError {
  constructor(regionId: string) {
    super(
      ErrorCode.REGION_IN_USE,
      `Cannot delete region ${regionId}: tenants are still assigned to it`,
      409,
      { region_id: regionId },
    );
    this.name = "RegionInUseError";
  }
}

/**
 * Raised when a tenant is created in or migrates to a region whose status is not `active`.
 */
export class RegionNotActiveError extends StratumError {
  constructor(regionId: string) {
    super(
      ErrorCode.REGION_NOT_ACTIVE,
      `Cannot assign a tenant to region ${regionId}: region is not active`,
      409,
      { region_id: regionId },
    );
    this.name = "RegionNotActiveError";
  }
}

export class WebhookNotFoundError extends StratumError {
  constructor(webhookId: string) {
    super(ErrorCode.WEBHOOK_NOT_FOUND, `Webhook not found: ${webhookId}`, 404);
    this.name = "WebhookNotFoundError";
  }
}

export class WebhookDeliveryError extends StratumError {
  constructor(webhookId: string, message: string) {
    super(
      ErrorCode.WEBHOOK_DELIVERY_FAILED,
      `Webhook delivery failed for ${webhookId}: ${message}`,
      500,
    );
    this.name = "WebhookDeliveryError";
  }
}

/**
 * Raised when a webhook URL fails registration/delivery-time validation:
 * unparseable, a non-http(s) scheme, or a target in a private/reserved/blocked
 * range (SSRF protection). Typed so a consumer can turn a rejected URL into a
 * 400 with `instanceof WebhookUrlValidationError` instead of matching the
 * human-readable message.
 */
export class WebhookUrlValidationError extends StratumError {
  constructor(message: string) {
    super(ErrorCode.WEBHOOK_URL_INVALID, message, 400);
    this.name = "WebhookUrlValidationError";
  }
}

export class RegionNotFoundError extends StratumError {
  constructor(regionId: string) {
    super(ErrorCode.REGION_NOT_FOUND, `Region not found: ${regionId}`, 404);
    this.name = "RegionNotFoundError";
  }
}

export class AbacPolicyNotFoundError extends StratumError {
  constructor(policyId: string) {
    super(
      ErrorCode.ABAC_POLICY_NOT_FOUND,
      `ABAC policy not found: ${policyId}`,
      404,
    );
    this.name = "AbacPolicyNotFoundError";
  }
}

export class InvalidAbacOperatorError extends StratumError {
  constructor(operator: string) {
    super(
      ErrorCode.INVALID_ABAC_OPERATOR,
      `Invalid ABAC operator: '${operator}'`,
      400,
    );
    this.name = "InvalidAbacOperatorError";
  }
}

export class AbacPolicyLockedError extends StratumError {
  constructor(policyName: string, lockerTenantId: string) {
    super(
      ErrorCode.ABAC_POLICY_LOCKED,
      `ABAC policy '${policyName}' is LOCKED by tenant ${lockerTenantId} and cannot be overridden`,
      403,
    );
    this.name = "AbacPolicyLockedError";
  }
}

/**
 * A stored encrypted value could not be decrypted: it is not in the Stratum
 * ciphertext format, or it fails authentication because it was encrypted
 * under a different key or HKDF salt (or was altered). The message never
 * contains the value. `cause` holds the underlying error.
 */
export class DecryptionError extends StratumError {
  constructor(reason: "format" | "authentication", options?: { cause?: unknown }) {
    super(
      ErrorCode.DECRYPTION_FAILED,
      reason === "format"
        ? "Cannot decrypt a stored value: Invalid encrypted value format"
        : "Cannot decrypt a stored value: it was encrypted under a different " +
            "STRATUM_ENCRYPTION_KEY or STRATUM_HKDF_SALT, or it was altered. During a key " +
            "or salt change, set STRATUM_ENCRYPTION_KEY_PREVIOUS and STRATUM_HKDF_SALT_PREVIOUS " +
            "to the earlier values.",
      500,
    );
    this.name = "DecryptionError";
    if (options && "cause" in options) {
      Object.defineProperty(this, "cause", { value: options.cause, writable: true, configurable: true });
    }
  }
}

/**
 * Raised when a tenant already has the domain, or when another tenant has it as
 * a verified domain. The message does not name the other tenant.
 */
export class TenantDomainConflictError extends StratumError {
  constructor(domain: string) {
    super(ErrorCode.TENANT_DOMAIN_CONFLICT, `Domain '${domain}' is already in use`, 409);
    this.name = "TenantDomainConflictError";
  }
}

export class TenantDomainNotFoundError extends StratumError {
  constructor(domain: string) {
    super(ErrorCode.TENANT_DOMAIN_NOT_FOUND, `The tenant does not have the domain '${domain}'`, 404);
    this.name = "TenantDomainNotFoundError";
  }
}
