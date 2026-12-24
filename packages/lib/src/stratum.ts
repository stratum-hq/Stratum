import crypto from "node:crypto";
import pg from "pg";
import * as tenantService from "./services/tenant-service.js";
import * as tenantDomainService from "./services/tenant-domain-service.js";
import * as hostService from "./services/host-service.js";
import * as configService from "./services/config-service.js";
import * as permissionService from "./services/permission-service.js";
import * as apiKeyService from "./services/api-key-service.js";
import * as webhookService from "./services/webhook-service.js";
import * as eventService from "./services/event-service.js";
import { signWebhookPayload } from "./webhook-signature.js";
import * as auditService from "./services/audit-service.js";
import * as consentService from "./services/consent-service.js";
import * as retentionService from "./services/retention-service.js";
import * as regionService from "./services/region-service.js";
import * as keyRotationService from "./services/key-rotation-service.js";
import * as roleService from "./services/role-service.js";
import * as abacService from "./services/abac-service.js";
import * as usageService from "./services/usage-service.js";
import { traced } from "./telemetry.js";
import { defaultLogger, type StratumLogger } from "./logger.js";
import { getTenantContext, runWithTenantContext } from "@stratum-hq/sdk";
import type {
  TenantNode,
  TenantDomain,
  CreateTenantInput,
  UpdateTenantInput,
  PaginationInput,
  PaginatedResult,
  ConfigEntry,
  SetConfigInput,
  BatchSetConfigEntry,
  ResolvedConfig,
  ResolvedConfigEntry,
  ResolveConfigOptions,
  BatchSetConfigResult,
  PermissionPolicy,
  CreatePermissionInput,
  UpdatePermissionInput,
  ResolvedPermission,
  Webhook,
  CreateWebhookInput,
  UpdateWebhookInput,
  WebhookEvent,
  WebhookDelivery,
  ListWebhookEventsQuery,
  AuditContext,
  AuditEntry,
  AuditLogQuery,
  RecordAuditEventInput,
  ConsentRecord,
  GrantConsentInput,
  Region,
  CreateRegionInput,
  UpdateRegionInput,
  TenantContext,
  TenantStatus,
  ResolvedTenantContext,
  ConfigDiff,
  ConfigDiffItem,
  ConfigDiffEntry,
  DriftStatus,
  DriftDetail,
  DriftResult,
  BatchDriftResult,
  AbacPolicy,
  CreateAbacPolicyInput,
  AbacEvaluationRequest,
  AbacEvaluationResult,
  ResolvedAbacPolicy,
  RecordUsageInput,
  UsageEvent,
  UsageAggregate,
  UsageAggregateQuery,
} from "@stratum-hq/core";
import { StratumError, TenantEvent, warnDeprecated } from "@stratum-hq/core";
import { assertRoleSubjectToRls, migrate } from "./migrate.js";
import { markAdminPool } from "./pool-helpers.js";
import { assertRoleName } from "./migration-sql.js";
import {
  checkRoleModel,
  currentLogin,
  warnLegacyKeyHash,
  warnLegacyKeyHashesDefault,
  warnNoAdminPool,
} from "./role-model.js";
import { redactUrlForAudit } from "./url-redaction.js";

export interface StratumOptions {
  /**
   * The application's pool. With `adminPool`, the library runs no query of
   * its own on it; initialize() only checks its role. Without `adminPool`,
   * the library runs every query on it. A 2.0 schema has no legacy
   * app.bypass_rls path, so a login that row-level security limits then has no
   * access across tenants.
   */
  pool: pg.Pool;
  /**
   * The library's own pool: a login that is a member of the control
   * role. Every library query and autoMigrate run on it. Optional
   * in 1.x, with a deprecation warning when absent; required in 2.0.
   */
  adminPool?: pg.Pool;
  /**
   * The control role. Default: the role the database's policies name, else
   * `stratum_control`. autoMigrate passes it to migrate().
   */
  controlRole?: string;
  /**
   * Accept API keys stored with the legacy unkeyed SHA-256 hash (version 1)
   * while STRATUM_API_KEY_HMAC_SECRET is set, and re-hash each one with HMAC
   * when it authenticates (a warning is logged once per process when that
   * happens). Default true in 1.x; the default becomes false in 2.0. Set it
   * to false to accept only HMAC hashes once the secret is set. Without the
   * secret, SHA-256 is the only hash and this option has no effect.
   */
  allowLegacyKeyHashes?: boolean;
  keyPrefix?: string;
  logger?: StratumLogger;
  /** Run migrations automatically on initialize(). Defaults to false. */
  autoMigrate?: boolean;
  /**
   * When true, initialize() (and migrations) hard-fail if the PG role has
   * BYPASSRLS. Checked on every initialize, whether or not a migration runs.
   * With adminPool, initialize() also fails when the login of pool does not
   * fit the role model, including when it can create objects in the schema
   * of the Stratum tables. Use in production.
   */
  enforceRls?: boolean;
}

export class Stratum {
  private readonly pool: pg.Pool;
  private readonly appPool: pg.Pool;
  private readonly hasAdminPool: boolean;
  private readonly controlRole: string | undefined;
  private readonly allowLegacyKeyHashes: boolean;
  private readonly keyPrefix: string;
  private readonly logger: StratumLogger;
  private readonly autoMigrate: boolean;
  private readonly enforceRls: boolean;
  private initPromise: Promise<void> | null = null;

  constructor(options: StratumOptions) {
    // Every library query runs on this.pool: the admin pool when there is one.
    this.pool = options.adminPool ?? options.pool;
    this.appPool = options.pool;
    this.hasAdminPool = options.adminPool !== undefined;
    if (options.controlRole !== undefined) assertRoleName(options.controlRole, "control role");
    this.controlRole = options.controlRole;
    this.allowLegacyKeyHashes = options.allowLegacyKeyHashes ?? true;
    this.keyPrefix = options.keyPrefix ?? "sk_live_";
    this.logger = options.logger ?? defaultLogger;
    this.autoMigrate = options.autoMigrate ?? false;
    this.enforceRls = options.enforceRls ?? false;
    if (options.adminPool) markAdminPool(options.adminPool);
    else warnNoAdminPool();
    // Read the option before its default applies: only an unset option changes in 2.0.
    if (options.allowLegacyKeyHashes === undefined && process.env.STRATUM_API_KEY_HMAC_SECRET) {
      warnLegacyKeyHashesDefault();
    }
  }

  /**
   * Initialize Stratum: runs migrations if autoMigrate is enabled.
   * Call this once before using any other methods. Safe to call multiple
   * times concurrently; subsequent calls return the same promise. After a
   * failure, the next call tries again.
   */
  async initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this._doInitialize().catch((err: unknown) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async _doInitialize(): Promise<void> {
    if (this.autoMigrate) {
      // Only local development and test runs may skip RLS enforcement; an
      // unset NODE_ENV counts as development.
      const nodeEnv = process.env.NODE_ENV || "development";
      if (nodeEnv !== "development" && nodeEnv !== "test" && !this.enforceRls) {
        this.logger.warn(
          `autoMigrate is enabled without enforceRls (NODE_ENV=${nodeEnv}). ` +
          "Set enforceRls: true for every deployment other than development and test.",
        );
      }
      if (this.hasAdminPool) {
        // autoMigrate grants the control role to the login of adminPool, so
        // that login must not be the application's.
        const admin = await currentLogin(this.pool);
        if (admin === (await currentLogin(this.appPool))) {
          throw new Error(
            `[stratum] adminPool and pool log in as the same role "${admin}". adminPool must be a separate ` +
              "login: autoMigrate makes it a member of the control role, which passes every Stratum policy.",
          );
        }
      }
      this.logger.info("running auto-migration");
      // With adminPool, enforceRls is about the application login, which
      // checkRoleModel checks below; the admin login may have BYPASSRLS.
      await migrate({
        pool: this.pool,
        enforceRls: this.enforceRls && !this.hasAdminPool,
        controlRole: this.controlRole,
        // Only the admin login may be granted the control role.
        applyControlRole: this.hasAdminPool,
      });
      this.logger.info("auto-migration complete");
    } else if (this.enforceRls) {
      await assertRoleSubjectToRls(this.appPool);
    }
    await checkRoleModel({
      adminPool: this.hasAdminPool ? this.pool : undefined,
      appPool: this.appPool,
      controlRole: this.controlRole,
      strict: this.enforceRls,
      logger: this.logger,
    });
  }

  // --- Flat-tenancy convenience API ---

  /** Create a root-level organization (flat-tenancy alias for createTenant). */
  async createOrganization(
    input: Omit<CreateTenantInput, "parent_id">,
    audit?: AuditContext,
  ): Promise<TenantNode> {
    return this.createTenant({ ...input, parent_id: null }, audit);
  }

  /**
   * List root-level organizations only (flat-tenancy alias).
   * Note: filters client-side after fetching. Adequate for the gateway
   * audience with few tenants. For large datasets, query with WHERE parent_id IS NULL directly.
   */
  async listOrganizations(
    pagination: PaginationInput,
  ): Promise<PaginatedResult<TenantNode>> {
    const result = await this.listTenants(pagination);
    return {
      ...result,
      data: result.data.filter((t) => t.parent_id === null),
    };
  }

  /** Get an organization by ID (flat-tenancy alias for getTenant). */
  getOrganization(id: string): Promise<TenantNode> {
    return this.getTenant(id);
  }

  // Internal event emission: fire-and-forget, errors are non-fatal
  private emitEvent(
    type: TenantEvent,
    tenantId: string,
    data: Record<string, unknown>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    parentSpan?: any,
  ): void {
    eventService.emitEvent(this.pool, type, tenantId, data).catch((err) => {
      // Record emission failure on the parent span if available, but never throw
      if (parentSpan) {
        try {
          parentSpan.addEvent("stratum.event_emission_failed", {
            "stratum.event_type": type,
            "stratum.error": err instanceof Error ? err.message : String(err),
          });
        } catch {
          // Swallow: telemetry must never affect the primary operation
        }
      }
    });
  }

  // Tenant operations
  async createTenant(input: CreateTenantInput, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.create", { slug: input.slug ?? "" }, async (span) => {
      const tenant = await tenantService.createTenant(this.pool, input);
      span.setAttribute("stratum.tenant_id", tenant.id);
      this.logger.info("tenant created", { tenant_id: tenant.id, name: tenant.name, slug: tenant.slug });
      this.emitEvent(TenantEvent.TENANT_CREATED, tenant.id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.created", "tenant", tenant.id, tenant.id,
          null, tenant as unknown as Record<string, unknown>,
        );
      }
      return tenant;
    });
  }
  getTenant(id: string, includeArchived?: boolean): Promise<TenantNode> {
    return traced("tenant.get", { tenant_id: id }, async () => {
      return tenantService.getTenant(this.pool, id, includeArchived);
    });
  }
  /**
   * Resolve a tenant by its globally-unique slug in one indexed lookup, the
   * slug-keyed counterpart to {@link getTenant}, mirroring its archived /
   * suspended handling. See {@link tenantService.getTenantBySlug}.
   */
  getTenantBySlug(slug: string, includeArchived?: boolean): Promise<TenantNode> {
    return traced("tenant.get_by_slug", { slug }, async () => {
      return tenantService.getTenantBySlug(this.pool, slug, includeArchived);
    });
  }
  /**
   * List tenants, active ones by default. Pass `status` to list pending,
   * suspended or archived tenants instead.
   */
  listTenants(pagination: PaginationInput, options?: { status?: TenantStatus }): Promise<PaginatedResult<TenantNode>> {
    return tenantService.listTenants(this.pool, pagination, options?.status);
  }
  async updateTenant(id: string, patch: UpdateTenantInput, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.update", { tenant_id: id }, async (span) => {
      const tenant = await tenantService.updateTenant(this.pool, id, patch);
      this.emitEvent(TenantEvent.TENANT_UPDATED, tenant.id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.updated", "tenant", id, id,
          null, patch as unknown as Record<string, unknown>,
        );
      }
      return tenant;
    });
  }
  /**
   * Archive a tenant.
   *
   * @deprecated Removed in 2.0. Use {@link archiveTenant} for a soft delete, or
   * {@link purgeTenant} for a permanent removal.
   */
  async deleteTenant(id: string, audit?: AuditContext): Promise<void> {
    warnDeprecated(
      "STRATUM_DELETE_TENANT",
      "deleteTenant is deprecated and will be removed in 2.0. Use archiveTenant for a soft delete, " +
        "or purgeTenant for a permanent removal.",
    );
    return this.archiveTenantAsDeleted(id, audit);
  }
  /**
   * Archives a tenant with the event and the audit action `tenant.deleted`.
   * Only the control plane calls it, for `DELETE /api/v1/tenants/:id`.
   *
   * @internal
   */
  async archiveTenantAsDeleted(id: string, audit?: AuditContext): Promise<void> {
    return traced("tenant.delete", { tenant_id: id }, async (span) => {
      await tenantService.deleteTenant(this.pool, id);
      this.emitEvent(TenantEvent.TENANT_DELETED, id, { tenant_id: id }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.deleted", "tenant", id, id,
        );
      }
    });
  }
  /**
   * Suspend an active tenant: a reversible block on access. Rejects if the
   * tenant is not active or has active children (suspend leaf-first). Reverse
   * with {@link resumeTenant}.
   */
  async suspendTenant(id: string, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.suspend", { tenant_id: id }, async (span) => {
      const tenant = await tenantService.suspendTenant(this.pool, id);
      this.emitEvent(TenantEvent.TENANT_SUSPENDED, id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.suspended", "tenant", id, id,
        );
      }
      return tenant;
    });
  }
  /**
   * Resume a suspended or archived tenant back to active, reversing suspend and
   * archive. Rejects if the tenant is already active or its parent is not
   * active (resume top-down).
   */
  async resumeTenant(id: string, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.resume", { tenant_id: id }, async (span) => {
      const tenant = await tenantService.resumeTenant(this.pool, id);
      this.emitEvent(TenantEvent.TENANT_RESUMED, id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.resumed", "tenant", id, id,
        );
      }
      return tenant;
    });
  }
  /**
   * Activate a pending tenant once its schema or database has been
   * provisioned. Tenants with their own storage are created pending and are
   * not usable until activated. Rejects if the tenant is not pending or its
   * parent is not active.
   *
   * If the database call fails with an error that is not a Stratum error, such
   * as a dropped connection, the activation can still have committed. The
   * tenant is then read again, and if it is active, this call succeeds and
   * emits the event once.
   */
  async activateTenant(id: string, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.activate", { tenant_id: id }, async (span) => {
      let tenant: TenantNode;
      try {
        tenant = await tenantService.activateTenant(this.pool, id);
      } catch (err) {
        // A Stratum error is a refusal made before any write, so nothing committed.
        if (err instanceof StratumError) throw err;
        const current = await tenantService.getTenant(this.pool, id, true).catch(() => undefined);
        if (current?.status !== "active") throw err;
        tenant = current;
      }
      this.emitEvent(TenantEvent.TENANT_ACTIVATED, id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.activated", "tenant", id, id,
        );
      }
      return tenant;
    });
  }
  /**
   * Archive a tenant: a reversible soft delete. Accepts an active or suspended
   * tenant; rejects if already archived or it has active children. Reverse with
   * {@link resumeTenant}. This is the canonical name for what {@link deleteTenant}
   * does.
   */
  async archiveTenant(id: string, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.archive", { tenant_id: id }, async (span) => {
      const tenant = await tenantService.archiveTenant(this.pool, id);
      this.emitEvent(TenantEvent.TENANT_ARCHIVED, id, { tenant }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.archived", "tenant", id, id,
        );
      }
      return tenant;
    });
  }
  async moveTenant(id: string, newParentId: string, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.move", { tenant_id: id, new_parent_id: newParentId }, async (span) => {
      const applied: configService.AppliedSensitiveFlag[] = [];
      const tenant = await tenantService.moveTenant(this.pool, id, newParentId, applied);
      this.emitEvent(TenantEvent.TENANT_MOVED, tenant.id, { tenant, new_parent_id: newParentId }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.moved", "tenant", id, id,
          null, null, { new_parent_id: newParentId },
        );
      }
      await this.auditSensitiveApplied(id, applied, audit);
      return tenant;
    });
  }
  getAncestors(id: string): Promise<TenantNode[]> {
    return tenantService.getAncestors(this.pool, id);
  }
  /** The root tenant for any tenant in the tree (itself if already a root). */
  getRoot(id: string): Promise<TenantNode> {
    return tenantService.getRoot(this.pool, id);
  }
  /**
   * Descendant subtree of a tenant, shallowest first. Excludes archived and
   * soft-deleted tenants by default; pass `includeArchived` to get the full
   * historical subtree. See {@link tenantService.getDescendants}.
   */
  getDescendants(id: string, includeArchived?: boolean): Promise<TenantNode[]> {
    return tenantService.getDescendants(this.pool, id, includeArchived);
  }
  getChildren(id: string): Promise<TenantNode[]> {
    return tenantService.getChildren(this.pool, id);
  }
  async reorderTenant(id: string, position: number, audit?: AuditContext): Promise<TenantNode> {
    return traced("tenant.reorder", { tenant_id: id, position }, async () => {
      const tenant = await tenantService.reorderTenant(this.pool, id, position);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "tenant.reordered", "tenant", id, id,
          null, null, { position },
        );
      }
      return tenant;
    });
  }

  // Tenant impersonation context
  async getTenantContext(tenantId: string, options?: ResolveConfigOptions): Promise<TenantContext> {
    const [tenant, config, permissions, ancestors] = await Promise.all([
      this.getTenant(tenantId),
      this.resolveConfig(tenantId, options),
      this.resolvePermissions(tenantId),
      this.getAncestors(tenantId),
    ]);
    return { tenant, config, permissions, ancestors };
  }

  // Config operations
  /**
   * Resolve a tenant's effective config. Sensitive values inherited from an
   * ancestor come back masked (`value: null`, `masked: true`) unless
   * `options.revealSensitive` is set, or `options.viewerTenantId` is the
   * tenant that set them.
   */
  resolveConfig(tenantId: string, options?: ResolveConfigOptions): Promise<ResolvedConfig> {
    return traced("config.resolve", { tenant_id: tenantId }, async () => {
      return configService.resolveConfig(this.pool, tenantId, options);
    });
  }
  async setConfig(tenantId: string, key: string, input: SetConfigInput, audit?: AuditContext): Promise<ConfigEntry> {
    return traced("config.set", { tenant_id: tenantId, config_key: key }, async (span) => {
      const applied: configService.AppliedSensitiveFlag[] = [];
      const entry = await configService.setConfig(this.pool, tenantId, key, input, applied);
      this.logger.info("config set", { tenant_id: tenantId, key });
      this.emitEvent(TenantEvent.CONFIG_UPDATED, tenantId, { key, entry }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "config.updated", "config", key, tenantId,
          null, (entry.sensitive ? { ...input, sensitive: true, value: "[REDACTED]" } : input) as unknown as Record<string, unknown>,
        );
      }
      await this.auditSensitiveApplied(tenantId, applied, audit);
      return entry;
    });
  }
  async deleteConfig(tenantId: string, key: string, audit?: AuditContext): Promise<void> {
    await configService.deleteConfig(this.pool, tenantId, key);
    this.emitEvent(TenantEvent.CONFIG_DELETED, tenantId, { key });
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "config.deleted", "config", key, tenantId,
      );
    }
  }
  getConfigWithInheritance(tenantId: string, options?: ResolveConfigOptions): Promise<ResolvedConfig> {
    return configService.getConfigWithInheritance(this.pool, tenantId, options);
  }

  // Config diff
  async diffConfig(tenantIdA: string, tenantIdB: string, options?: ResolveConfigOptions): Promise<ConfigDiff> {
    const [tenantA, tenantB, configA, configB] = await Promise.all([
      this.getTenant(tenantIdA),
      this.getTenant(tenantIdB),
      this.resolveConfig(tenantIdA, options),
      this.resolveConfig(tenantIdB, options),
    ]);

    const allKeys = new Set<string>([
      ...Object.keys(configA),
      ...Object.keys(configB),
    ]);

    const toDiffEntry = (entry: ResolvedConfigEntry): ConfigDiffEntry => {
      let status: "inherited" | "own" | "locked";
      if (entry.locked) {
        status = "locked";
      } else if (entry.inherited) {
        status = "inherited";
      } else {
        status = "own";
      }
      return {
        value: entry.value,
        status,
        source: entry.source_tenant_id,
        ...(entry.masked ? { masked: true } : {}),
      };
    };

    const diff: ConfigDiffItem[] = [];
    for (const key of [...allKeys].sort()) {
      diff.push({
        key,
        tenant_a: configA[key] ? toDiffEntry(configA[key]) : null,
        tenant_b: configB[key] ? toDiffEntry(configB[key]) : null,
      });
    }

    return {
      tenant_a: { id: tenantA.id, name: tenantA.name },
      tenant_b: { id: tenantB.id, name: tenantB.name },
      diff,
    };
  }

  // Config drift
  async computeDrift(parentId: string, childId: string): Promise<DriftResult> {
    return traced("config.compute_drift", { parent_id: parentId, child_id: childId }, async () => {
      const diff = await this.diffConfig(parentId, childId);

      const details: DriftDetail[] = [];
      let overrides = 0;
      let missing = 0;
      let conflicts = 0;

      for (const item of diff.diff) {
        const parentEntry = item.tenant_a;
        const childEntry = item.tenant_b;
        const locked = parentEntry?.status === "locked";

        let status: DriftStatus;

        if (parentEntry === null && childEntry !== null) {
          // Key exists only on child: treat as override
          status = "override";
          overrides++;
        } else if (parentEntry !== null && childEntry === null) {
          // Key exists on parent but not on child
          status = "missing";
          missing++;
        } else if (parentEntry !== null && childEntry !== null) {
          // A masked value is withheld, so it cannot be compared. Entries with
          // the same source are the same stored entry.
          const masked = parentEntry.masked === true || childEntry.masked === true;
          const sameValue =
            parentEntry.source === childEntry.source ||
            (!masked && JSON.stringify(parentEntry.value) === JSON.stringify(childEntry.value));

          if (sameValue) {
            // Child inherits the parent's value or has the same value
            status = "ok";
          } else if (locked) {
            // Child has overridden a locked parent value
            status = "conflict";
            conflicts++;
          } else {
            // The child, or a tenant between the two, has set another value
            status = "override";
            overrides++;
          }
        } else {
          status = "ok";
        }

        details.push({
          key: item.key,
          status,
          parentValue: parentEntry?.value,
          childValue: childEntry?.value,
          locked,
        });
      }

      // Determine worst status: conflict > missing > override > ok
      const statusRank: Record<DriftStatus, number> = { ok: 0, override: 1, missing: 2, conflict: 3 };
      let worstStatus: DriftStatus = "ok";
      for (const detail of details) {
        if (statusRank[detail.status] > statusRank[worstStatus]) {
          worstStatus = detail.status;
        }
      }

      return {
        tenant_id: diff.tenant_b.id,
        tenant_name: diff.tenant_b.name,
        status: worstStatus,
        overrides,
        missing,
        conflicts,
        details,
      };
    });
  }

  async batchComputeDrift(parentId: string, childIds: string[]): Promise<BatchDriftResult> {
    return traced("config.batch_compute_drift", { parent_id: parentId, child_count: childIds.length }, async () => {
      const parent = await this.getTenant(parentId);
      const results = await Promise.all(childIds.map((childId) => this.computeDrift(parentId, childId)));

      const summary: Record<DriftStatus, number> = { ok: 0, override: 0, missing: 0, conflict: 0 };
      for (const result of results) {
        summary[result.status]++;
      }

      return {
        parent_id: parent.id,
        parent_name: parent.name,
        results,
        summary,
      };
    });
  }

  // Permission operations
  resolvePermissions(tenantId: string): Promise<Record<string, ResolvedPermission>> {
    return traced("permissions.resolve", { tenant_id: tenantId }, async () => {
      return permissionService.resolvePermissions(this.pool, tenantId);
    });
  }
  async createPermission(tenantId: string, input: CreatePermissionInput, audit?: AuditContext): Promise<PermissionPolicy> {
    return traced("permission.create", { tenant_id: tenantId }, async (span) => {
      const policy = await permissionService.createPermission(this.pool, tenantId, input);
      this.emitEvent(TenantEvent.PERMISSION_CREATED, tenantId, { policy }, span);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "permission.created", "permission", policy.id, tenantId,
          null, policy as unknown as Record<string, unknown>,
        );
      }
      return policy;
    });
  }
  async updatePermission(tenantId: string, policyId: string, input: UpdatePermissionInput, audit?: AuditContext): Promise<PermissionPolicy> {
    const policy = await permissionService.updatePermission(this.pool, tenantId, policyId, input);
    this.emitEvent(TenantEvent.PERMISSION_UPDATED, tenantId, { policy });
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "permission.updated", "permission", policyId, tenantId,
        null, input as unknown as Record<string, unknown>,
      );
    }
    return policy;
  }
  async deletePermission(tenantId: string, policyId: string, audit?: AuditContext): Promise<void> {
    await permissionService.deletePermission(this.pool, tenantId, policyId);
    this.emitEvent(TenantEvent.PERMISSION_DELETED, tenantId, { policy_id: policyId });
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "permission.deleted", "permission", policyId, tenantId,
      );
    }
  }

  // API Key operations
  /**
   * Creates an API key and returns its plaintext once.
   * Pass `null` as tenantId to create a global key, which is not limited to one tenant.
   */
  createApiKey(tenantId: string | null, nameOrOptions?: string | apiKeyService.CreateApiKeyOptions, expiresAt?: Date, audit?: AuditContext): Promise<apiKeyService.CreatedApiKey> {
    return traced("api_key.create", { tenant_id: tenantId ?? undefined }, async () => {
      const created = await apiKeyService.createApiKey(this.pool, this.keyPrefix, tenantId, nameOrOptions, expiresAt);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "api_key.created", "api_key", created.id, created.tenant_id,
          null, { name: created.name, key_prefix: created.key_prefix } as Record<string, unknown>,
        );
      }
      return created;
    });
  }
  validateApiKey(key: string): Promise<apiKeyService.ValidatedApiKey | null> {
    return traced("api_key.validate", {}, async () => {
      return apiKeyService.validateApiKey(this.pool, key, {
        allowLegacyHashes: this.allowLegacyKeyHashes,
        onLegacyHash: () => warnLegacyKeyHash(this.logger),
      });
    });
  }
  revokeApiKey(keyId: string, audit?: AuditContext): Promise<boolean> {
    return traced("api_key.revoke", { key_id: keyId }, async () => {
      const before = audit ? await apiKeyService.getApiKey(this.pool, keyId) : null;
      const revoked = await apiKeyService.revokeApiKey(this.pool, keyId);
      if (audit && revoked) {
        await auditService.createAuditEntry(
          this.pool, audit, "api_key.revoked", "api_key", keyId, before?.tenant_id ?? null,
          before ? ({ name: before.name, revoked_at: before.revoked_at } as Record<string, unknown>) : null,
        );
      }
      return revoked;
    });
  }
  async rotateApiKey(keyId: string, newName?: string, audit?: AuditContext): Promise<apiKeyService.CreatedApiKey> {
    const rotated = await apiKeyService.rotateApiKey(this.pool, this.keyPrefix, keyId, newName);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "api_key.rotated", "api_key", rotated.id, rotated.tenant_id,
        { id: keyId }, { id: rotated.id, name: rotated.name, key_prefix: rotated.key_prefix } as Record<string, unknown>,
      );
    }
    return rotated;
  }
  listApiKeys(tenantId?: string): Promise<Array<{ id: string; tenant_id: string | null; name: string | null; created_at: Date; last_used_at: Date | null; revoked_at: Date | null; expires_at: Date | null }>> {
    return apiKeyService.listApiKeys(this.pool, tenantId);
  }
  getApiKey(id: string): Promise<{ id: string; tenant_id: string | null; name: string | null; created_at: Date; last_used_at: Date | null; revoked_at: Date | null; expires_at: Date | null } | null> {
    return apiKeyService.getApiKey(this.pool, id);
  }
  listDormantKeys(dormantDays?: number): Promise<Array<{ id: string; tenant_id: string | null; name: string | null; last_used_at: Date | null; created_at: Date }>> {
    return apiKeyService.listDormantKeys(this.pool, dormantDays);
  }

  // Custom domain operations
  async addTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<TenantDomain> {
    const added = await tenantDomainService.addTenantDomain(this.pool, tenantId, domain);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant_domain.added", "tenant_domain", added.id, tenantId,
        null, { domain: added.domain, verified_at: added.verified_at },
      );
    }
    return added;
  }
  /** Sets the domain to verified. The caller checks the ownership of the domain before this call. */
  async verifyTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<TenantDomain> {
    const { domain: verified, changed } = await tenantDomainService.verifyTenantDomain(this.pool, tenantId, domain);
    if (audit && changed) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant_domain.verified", "tenant_domain", verified.id, tenantId,
        null, { domain: verified.domain, verified_at: verified.verified_at },
      );
    }
    return verified;
  }
  async removeTenantDomain(tenantId: string, domain: string, audit?: AuditContext): Promise<void> {
    const removed = await tenantDomainService.removeTenantDomain(this.pool, tenantId, domain);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant_domain.removed", "tenant_domain", removed.id, tenantId,
        { domain: removed.domain, verified_at: removed.verified_at },
      );
    }
  }
  listTenantDomains(tenantId: string): Promise<TenantDomain[]> {
    return tenantDomainService.listTenantDomains(this.pool, tenantId);
  }
  /**
   * Returns the active or suspended tenant of a request host, or null.
   * A host selects a tenant. It does not authenticate a user.
   */
  resolveTenantByHost(host: string, options?: { baseDomains?: string[] }): Promise<TenantNode | null> {
    return hostService.resolveTenantByHost(this.pool, host, options);
  }

  // Webhook operations
  async createWebhook(input: CreateWebhookInput, audit?: AuditContext): Promise<Webhook> {
    await eventService.validateWebhookUrlWithDns(input.url);
    const webhook = await webhookService.createWebhook(this.pool, input);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "webhook.created", "webhook", webhook.id, input.tenant_id ?? null,
        null, { url: redactUrlForAudit(webhook.url), events: webhook.events } as Record<string, unknown>,
      );
    }
    return webhook;
  }
  getWebhook(id: string): Promise<Webhook> {
    return webhookService.getWebhook(this.pool, id);
  }
  listWebhooks(tenantId?: string): Promise<Webhook[]> {
    return webhookService.listWebhooks(this.pool, tenantId);
  }
  async updateWebhook(id: string, input: UpdateWebhookInput, audit?: AuditContext): Promise<Webhook> {
    if (input.url !== undefined) {
      await eventService.validateWebhookUrlWithDns(input.url);
    }
    const webhook = await webhookService.updateWebhook(this.pool, id, input);
    if (audit) {
      const auditState: Record<string, unknown> = { ...input };
      if (input.secret !== undefined) auditState.secret = "[REDACTED]";
      if (input.url !== undefined) auditState.url = redactUrlForAudit(input.url);
      await auditService.createAuditEntry(
        this.pool, audit, "webhook.updated", "webhook", id, webhook.tenant_id,
        null, auditState,
      );
    }
    return webhook;
  }
  async deleteWebhook(id: string, audit?: AuditContext): Promise<void> {
    if (audit) {
      const webhook = await webhookService.getWebhook(this.pool, id);
      await webhookService.deleteWebhook(this.pool, id);
      await auditService.createAuditEntry(
        this.pool, audit, "webhook.deleted", "webhook", id, webhook.tenant_id,
      );
    } else {
      await webhookService.deleteWebhook(this.pool, id);
    }
  }
  listWebhookDeliveries(webhookId: string): Promise<Record<string, unknown>[]> {
    return webhookService.listWebhookDeliveries(this.pool, webhookId);
  }
  /** List a tenant's webhook events, newest first (tenant-scoped, paginated). */
  listWebhookEvents(query: ListWebhookEventsQuery): Promise<WebhookEvent[]> {
    return webhookService.listWebhookEvents(this.pool, query);
  }
  /** List every delivery recorded for a single webhook event. */
  listDeliveriesByEvent(eventId: string): Promise<WebhookDelivery[]> {
    return webhookService.listDeliveriesByEvent(this.pool, eventId);
  }
  async testWebhook(id: string): Promise<{ success: boolean; response_code: number | null; error?: string }> {
    const webhook = await webhookService.getWebhookWithSecret(this.pool, id);

    // SSRF protection
    await eventService.validateWebhookUrlWithDns(webhook.url);

    const testPayload = JSON.stringify({
      id: crypto.randomUUID(),
      type: "webhook.test",
      tenant_id: webhook.tenant_id ?? "00000000-0000-0000-0000-000000000000",
      data: { message: "This is a test delivery from Stratum" },
      created_at: new Date().toISOString(),
    });

    // Sign with the actual secret (decrypted)
    const rawSecret = webhookService.decryptSecret(webhook.secret_hash);
    const timestamp = new Date().toISOString();
    const signature = signWebhookPayload(rawSecret, timestamp, testPayload);

    try {
      // Same pinned delivery path as automatic delivery.
      const status = await eventService.postWebhook(
        webhook.url,
        {
          "Content-Type": "application/json",
          "X-Stratum-Event": "webhook.test",
          "X-Stratum-Signature": signature,
          "X-Stratum-Delivery-ID": crypto.randomUUID(),
          "X-Stratum-Timestamp": timestamp,
        },
        testPayload,
      );
      return { success: status >= 200 && status < 300, response_code: status };
    } catch (err) {
      return {
        success: false,
        response_code: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Webhook delivery operations
  listFailedDeliveries(limit?: number, tenantId?: string): Promise<Record<string, unknown>[]> {
    return eventService.listFailedDeliveries(this.pool, limit, tenantId);
  }
  retryDelivery(deliveryId: string): Promise<boolean> {
    return eventService.retryDelivery(this.pool, deliveryId);
  }
  /**
   * Delivers every webhook delivery that is due. Retries run by themselves
   * while the process lives; call this at startup and on a schedule to also
   * pick up deliveries that a stopped process left behind.
   */
  processWebhookDeliveries(): Promise<void> {
    return eventService.processDeliveries(this.pool);
  }
  retryFailedDeliveries(tenantId?: string): Promise<number> {
    return eventService.retryFailedDeliveries(this.pool, tenantId);
  }
  getDeliveryStats(tenantId?: string): Promise<eventService.DeliveryStats> {
    return eventService.getDeliveryStats(this.pool, tenantId);
  }

  // Audit log operations
  queryAuditLogs(query: AuditLogQuery): Promise<AuditEntry[]> {
    return auditService.queryAuditLogs(this.pool, query);
  }
  getAuditEntry(id: string): Promise<AuditEntry | null> {
    return auditService.getAuditEntry(this.pool, id);
  }
  /**
   * Append a custom audit event to Stratum's audit_logs through the public
   * surface. The row is stamped for `input.tenantId` (and no other tenant) and
   * is immediately queryable via {@link queryAuditLogs}. See
   * {@link auditService.recordAuditEvent}.
   */
  recordAuditEvent(input: RecordAuditEventInput): Promise<AuditEntry> {
    return auditService.recordAuditEvent(this.pool, input);
  }

  // Consent operations
  async grantConsent(tenantId: string, input: GrantConsentInput, audit?: AuditContext): Promise<ConsentRecord> {
    const record = await consentService.grantConsent(this.pool, tenantId, input);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "consent.granted", "consent", record.id, tenantId,
        null, { subject_id: input.subject_id, purpose: input.purpose } as Record<string, unknown>,
      );
    }
    return record;
  }
  async revokeConsent(tenantId: string, subjectId: string, purpose: string, audit?: AuditContext): Promise<boolean> {
    const result = await consentService.revokeConsent(this.pool, tenantId, subjectId, purpose);
    if (audit && result) {
      await auditService.createAuditEntry(
        this.pool, audit, "consent.revoked", "consent", purpose, tenantId,
        null, { subject_id: subjectId, purpose } as Record<string, unknown>,
      );
    }
    return result;
  }
  listConsent(tenantId: string, subjectId?: string): Promise<ConsentRecord[]> {
    return consentService.listConsent(this.pool, tenantId, subjectId);
  }
  getActiveConsent(tenantId: string, subjectId: string, purpose: string): Promise<ConsentRecord | null> {
    return consentService.getActiveConsent(this.pool, tenantId, subjectId, purpose);
  }

  // Data retention & GDPR operations
  async purgeExpiredData(retentionDays?: number, audit?: AuditContext): Promise<{ deleted_count: number }> {
    const result = await retentionService.purgeExpiredData(this.pool, retentionDays);
    // Written after the purge so the entry itself is not purged.
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "data.expired_purged", "system", "retention", null,
        null, null, { retention_days: retentionDays ?? null, deleted_count: result.deleted_count },
      );
    }
    return result;
  }
  async purgeTenant(tenantId: string, audit?: AuditContext): Promise<void> {
    this.logger.warn("purging tenant data", { tenant_id: tenantId });
    await retentionService.purgeTenant(this.pool, tenantId);
    // Write audit entry AFTER purge with null tenant_id so it survives the purge
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant.purged", "tenant", tenantId, null,
        null, null, { purged_tenant_id: tenantId },
      );
    }
  }
  async exportTenantData(tenantId: string, audit?: AuditContext): Promise<Record<string, unknown>> {
    const data = await retentionService.exportTenantData(this.pool, tenantId);
    if (audit) {
      await auditService.createAuditEntry(this.pool, audit, "tenant.exported", "tenant", tenantId, tenantId);
    }
    return data;
  }

  // Region operations
  async createRegion(input: CreateRegionInput, audit?: AuditContext): Promise<Region> {
    const region = await regionService.createRegion(this.pool, input);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "region.created", "region", region.id, null,
        null, (input.control_plane_url
          ? { ...input, control_plane_url: redactUrlForAudit(input.control_plane_url) }
          : input) as unknown as Record<string, unknown>,
      );
    }
    return region;
  }
  getRegion(id: string): Promise<Region> {
    return regionService.getRegion(this.pool, id);
  }
  listRegions(): Promise<Region[]> {
    return regionService.listRegions(this.pool);
  }
  async updateRegion(id: string, input: UpdateRegionInput, audit?: AuditContext): Promise<Region> {
    const region = await regionService.updateRegion(this.pool, id, input);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "region.updated", "region", id, null,
        null, (input.control_plane_url
          ? { ...input, control_plane_url: redactUrlForAudit(input.control_plane_url) }
          : input) as unknown as Record<string, unknown>,
      );
    }
    return region;
  }
  async deleteRegion(id: string, audit?: AuditContext): Promise<void> {
    await regionService.deleteRegion(this.pool, id);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "region.deleted", "region", id, null,
      );
    }
  }
  async migrateRegion(tenantId: string, newRegionId: string, audit?: AuditContext): Promise<void> {
    await regionService.migrateRegion(this.pool, tenantId, newRegionId);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant.region_migrated", "tenant", tenantId, tenantId,
        null, null, { new_region_id: newRegionId },
      );
    }
  }

  // Role operations (RBAC)
  async createRole(input: roleService.CreateRoleInput, audit?: AuditContext): Promise<roleService.Role> {
    const role = await roleService.createRole(this.pool, input);
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "role.created", "role", role.id, input.tenant_id ?? null,
        null, { name: role.name, scopes: role.scopes } as Record<string, unknown>,
      );
    }
    return role;
  }
  getRole(id: string): Promise<roleService.Role | null> {
    return roleService.getRole(this.pool, id);
  }
  listRoles(tenantId?: string): Promise<roleService.Role[]> {
    return roleService.listRoles(this.pool, tenantId);
  }
  async updateRole(id: string, input: roleService.UpdateRoleInput, audit?: AuditContext): Promise<roleService.Role | null> {
    const role = await roleService.updateRole(this.pool, id, input);
    if (audit && role) {
      await auditService.createAuditEntry(
        this.pool, audit, "role.updated", "role", id, role.tenant_id,
        null, input as unknown as Record<string, unknown>,
      );
    }
    return role;
  }
  async deleteRole(id: string, audit?: AuditContext): Promise<boolean> {
    const before = audit ? await roleService.getRole(this.pool, id) : null;
    const deleted = await roleService.deleteRole(this.pool, id);
    if (audit && deleted) {
      await auditService.createAuditEntry(
        this.pool, audit, "role.deleted", "role", id, before?.tenant_id ?? null,
        before ? ({ name: before.name, scopes: before.scopes } as Record<string, unknown>) : null,
      );
    }
    return deleted;
  }
  async assignRoleToKey(keyId: string, roleId: string, audit?: AuditContext): Promise<boolean> {
    const assigned = await roleService.assignRoleToKey(this.pool, keyId, roleId);
    if (audit && assigned) {
      const key = await apiKeyService.getApiKey(this.pool, keyId);
      await auditService.createAuditEntry(
        this.pool, audit, "api_key.role_assigned", "api_key", keyId, key?.tenant_id ?? null,
        null, { role_id: roleId },
      );
    }
    return assigned;
  }
  async removeRoleFromKey(keyId: string, audit?: AuditContext): Promise<boolean> {
    const removed = await roleService.removeRoleFromKey(this.pool, keyId);
    if (audit && removed) {
      const key = await apiKeyService.getApiKey(this.pool, keyId);
      await auditService.createAuditEntry(
        this.pool, audit, "api_key.role_removed", "api_key", keyId, key?.tenant_id ?? null,
      );
    }
    return removed;
  }
  resolveKeyScopes(keyId: string): Promise<string[]> {
    return roleService.resolveKeyScopes(this.pool, keyId);
  }

  /**
   * Assign a role to any principal (an application user, service account, etc.),
   * not just an API key. One role per principal. See resolvePrincipalScopes.
   */
  async assignRole(principalType: string, principalId: string, roleId: string, tenantId?: string, audit?: AuditContext): Promise<boolean> {
    const assigned = await roleService.assignRole(this.pool, principalType, principalId, roleId, tenantId);
    if (audit && assigned) {
      const role = await roleService.getRole(this.pool, roleId);
      await auditService.createAuditEntry(
        this.pool, audit, "principal.role_assigned", "principal", `${principalType}:${principalId}`,
        role?.tenant_id ?? tenantId ?? null,
        null, { role_id: roleId },
      );
    }
    return assigned;
  }
  async removeRole(principalType: string, principalId: string, audit?: AuditContext): Promise<boolean> {
    const roleId = audit ? await roleService.getPrincipalRoleId(this.pool, principalType, principalId) : null;
    const removed = await roleService.removeRole(this.pool, principalType, principalId);
    if (audit && removed) {
      const role = roleId ? await roleService.getRole(this.pool, roleId) : null;
      await auditService.createAuditEntry(
        this.pool, audit, "principal.role_removed", "principal", `${principalType}:${principalId}`,
        role?.tenant_id ?? null,
        roleId ? { role_id: roleId } : null,
      );
    }
    return removed;
  }
  /**
   * Resolve a principal's effective scopes via its assigned role ([] if none).
   * Pass tenantId to scope to a tenant (rejects a role owned by another tenant).
   */
  resolvePrincipalScopes(principalType: string, principalId: string, tenantId?: string): Promise<string[]> {
    return roleService.resolvePrincipalScopes(this.pool, principalType, principalId, tenantId);
  }

  // ABAC operations
  createAbacPolicy(tenantId: string, input: CreateAbacPolicyInput, audit?: AuditContext): Promise<AbacPolicy> {
    return traced("abac.create_policy", { tenant_id: tenantId }, async () => {
      const policy = await abacService.createAbacPolicy(this.pool, tenantId, input);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "abac_policy.created", "abac_policy", policy.id, tenantId,
          null, policy as unknown as Record<string, unknown>,
        );
      }
      return policy;
    });
  }
  getAbacPolicies(tenantId: string): Promise<AbacPolicy[]> {
    return traced("abac.get_policies", { tenant_id: tenantId }, async () => {
      return abacService.getAbacPolicies(this.pool, tenantId);
    });
  }
  resolveAbacPolicies(tenantId: string): Promise<ResolvedAbacPolicy[]> {
    return traced("abac.resolve_policies", { tenant_id: tenantId }, async () => {
      return abacService.resolveAbacPolicies(this.pool, tenantId);
    });
  }
  evaluateAbac(tenantId: string, request: AbacEvaluationRequest): Promise<AbacEvaluationResult> {
    return traced("abac.evaluate", { tenant_id: tenantId, action: request.action }, async () => {
      return abacService.evaluateAbac(this.pool, tenantId, request);
    });
  }
  deleteAbacPolicy(tenantId: string, policyId: string, audit?: AuditContext): Promise<void> {
    return traced("abac.delete_policy", { tenant_id: tenantId, policy_id: policyId }, async () => {
      const before = audit
        ? (await abacService.getAbacPolicies(this.pool, tenantId)).find((p) => p.id === policyId) ?? null
        : null;
      await abacService.deleteAbacPolicy(this.pool, tenantId, policyId);
      if (audit) {
        await auditService.createAuditEntry(
          this.pool, audit, "abac_policy.deleted", "abac_policy", policyId, tenantId,
          before as unknown as Record<string, unknown> | null,
        );
      }
    });
  }

  // Usage metering operations (FR-58)
  /**
   * Record a countable usage event for a tenant. Pass `idempotency_key` to make
   * the write safe to retry; a duplicate key is a no-op that returns the
   * original event. See {@link usageService.recordUsage}.
   */
  recordUsage(tenantId: string, input: RecordUsageInput): Promise<UsageEvent> {
    return traced("usage.record", { tenant_id: tenantId, metric: input.metric }, async () => {
      return usageService.recordUsage(this.pool, tenantId, input);
    });
  }
  /**
   * Aggregate one tenant's usage per metric over an optional half-open window
   * [from, to) on occurred_at. See {@link usageService.aggregateUsage}.
   */
  aggregateUsage(query: UsageAggregateQuery): Promise<UsageAggregate[]> {
    return traced("usage.aggregate", { tenant_id: query.tenant_id }, async () => {
      return usageService.aggregateUsage(this.pool, query);
    });
  }

  // Batch operations
  async batchCreateTenants(inputs: CreateTenantInput[], audit?: AuditContext): Promise<tenantService.BatchCreateResult> {
    const result = await tenantService.batchCreateTenants(this.pool, inputs);
    for (const tenant of result.created) {
      this.emitEvent(TenantEvent.TENANT_CREATED, tenant.id, { tenant });
    }
    if (audit && result.created.length > 0) {
      await auditService.createAuditEntry(
        this.pool, audit, "tenant.batch_created", "tenant", result.created[0].id, null,
        null, { count: result.created.length, slugs: result.created.map((t) => t.slug) } as Record<string, unknown>,
      );
    }
    return result;
  }
  async batchSetConfig(
    tenantId: string,
    entries: BatchSetConfigEntry[],
    audit?: AuditContext,
  ): Promise<BatchSetConfigResult> {
    return traced("config.batch_set", { tenant_id: tenantId, entry_count: entries.length }, async (span) => {
      const applied: configService.AppliedSensitiveFlag[] = [];
      const batchResult = await configService.batchSetConfig(this.pool, tenantId, entries, applied);
      const succeededResults = batchResult.results.filter((r) => r.status === "ok" && r.entry);
      for (const r of succeededResults) {
        this.emitEvent(TenantEvent.CONFIG_UPDATED, tenantId, { key: r.key, entry: r.entry }, span);
      }
      if (audit && succeededResults.length > 0) {
        await auditService.createAuditEntry(
          this.pool, audit, "config.batch_updated", "config", succeededResults[0].key, tenantId,
          null, {
            count: succeededResults.length,
            keys: succeededResults.map((r) => r.key),
            failed: batchResult.failed,
          } as Record<string, unknown>,
        );
      }
      await this.auditSensitiveApplied(tenantId, applied, audit);
      return batchResult;
    });
  }

  /**
   * Records which descendant config entries a write stored as sensitive:
   * tenant IDs and keys only, never values. The entry's resource is the
   * tenant whose write applied the flag.
   */
  private async auditSensitiveApplied(
    tenantId: string,
    applied: configService.AppliedSensitiveFlag[],
    audit?: AuditContext,
  ): Promise<void> {
    if (applied.length === 0) return;
    this.logger.info("config sensitive flag applied to descendant entries", { tenant_id: tenantId, count: applied.length });
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "config.sensitive_applied", "config", tenantId, tenantId,
        null, { count: applied.length, entries: applied } as unknown as Record<string, unknown>,
      );
    }
  }

  /**
   * Stores as sensitive, and encrypts, every config entry whose key an
   * ancestor of its tenant marks sensitive. Run it once after upgrading, to
   * apply the flag to overrides stored before writes did so. Safe to repeat.
   * Returns the number of entries changed.
   */
  async applySensitiveConfigFlags(audit?: AuditContext): Promise<number> {
    const updated = await configService.applySensitiveConfigFlags(this.pool);
    this.logger.info("config sensitive flags applied", { config_entries_updated: updated });
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "config.sensitive_flags_applied", "system", "config_entries", null,
        null, { config_entries_updated: updated },
      );
    }
    return updated;
  }

  // Encryption key rotation
  async rotateEncryptionKey(
    oldKeyMaterial: string,
    newKeyMaterial: string,
    audit?: AuditContext,
    salts?: keyRotationService.KeyRotationSalts,
  ): Promise<keyRotationService.KeyRotationResult> {
    const result = await keyRotationService.rotateEncryptionKey(
      this.pool, oldKeyMaterial, newKeyMaterial, undefined, salts,
    );
    const summary = {
      config_entries_rotated: result.config_entries_rotated,
      webhooks_rotated: result.webhooks_rotated,
      already_rotated: result.already_rotated,
      unreadable: result.unreadable.length,
    };
    this.logger.warn("encryption key rotated", summary);
    // These rows still need a key that the run did not have, so the operator must act before retiring the old key.
    if (result.unreadable.length > 0) {
      this.logger.warn("encryption key rotation left unreadable rows", {
        unreadable: result.unreadable.length,
        rows: result.unreadable,
      });
    }
    if (audit) {
      await auditService.createAuditEntry(
        this.pool, audit, "encryption.key_rotated", "system", "encryption_key", null,
        null, summary,
      );
    }
    return result;
  }

  // --- AsyncLocalStorage convenience methods ---

  /**
   * Returns the current tenant ID from the AsyncLocalStorage context, or
   * undefined if called outside an active tenant context.
   */
  static currentTenantId(): string | undefined {
    try {
      return getTenantContext().tenant_id;
    } catch {
      return undefined;
    }
  }

  /**
   * Returns the full ResolvedTenantContext object from the AsyncLocalStorage
   * context, or undefined if called outside an active tenant context.
   */
  static currentTenantContext(): ResolvedTenantContext | undefined {
    try {
      return getTenantContext();
    } catch {
      return undefined;
    }
  }

  /**
   * Executes a function within a tenant context backed by AsyncLocalStorage.
   * Wraps runWithTenantContext from @stratum-hq/sdk.
   */
  static runWithTenant<T>(ctx: ResolvedTenantContext, fn: () => T): T {
    return runWithTenantContext(ctx, fn);
  }
}
