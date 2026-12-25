# @stratum-hq/core

## 2.0.0

### Major Changes

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- 87e4080: 2.0 removes these names. Each one has this replacement:

  - `deleteTenant` of `Stratum` and `StratumClient`: `archiveTenant` for a soft
    delete, or `purgeTenant` for a permanent removal. `archiveTenant` of the
    library emits and audits `tenant.archived`, not `tenant.deleted`.
  - `TenantEvent.TENANT_PURGED` (`tenant.purged`): none, because it never fired. A
    webhook create or change that names it is a validation error, HTTP 400 in the
    control plane. The audit action `tenant.purged` stays.
  - `SUPPORTED_ISOLATION_STRATEGIES_V1`: `SUPPORTED_ISOLATION_STRATEGIES`.
  - `createTenantView` and `setTenantSession` of `@stratum-hq/mysql`: the scoped
    methods of `MysqlSharedAdapter`.
  - `dropTenantView`: a `DROP VIEW` statement.

  `DELETE /api/v1/tenants/:id` keeps its response, webhook event and audit action.

## 2.0.0-rc.1

### Major Changes

- e7a6d3a: The package requires Node.js 22.12 or later. Releases before 22.12
  are not supported. Upgrade Node.js before you upgrade the package. Projects that
  `@stratum-hq/create` generates require Node.js 22.12 or later too.

  On an older Node.js release, `@stratum-hq/lib`, the control plane and the CLI
  still start. They emit one `STRATUM_NODE_VERSION` warning, now of the type
  `Warning`, so `--no-deprecation` does not hide it.

  To upgrade from 1.x, follow the guide
  [Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

- 87e4080: 2.0 removes these names. Each one has this replacement:

  - `deleteTenant` of `Stratum` and `StratumClient`: `archiveTenant` for a soft
    delete, or `purgeTenant` for a permanent removal. `archiveTenant` of the
    library emits and audits `tenant.archived`, not `tenant.deleted`.
  - `TenantEvent.TENANT_PURGED` (`tenant.purged`): none, because it never fired. A
    webhook create or change that names it is a validation error, HTTP 400 in the
    control plane. The audit action `tenant.purged` stays.
  - `SUPPORTED_ISOLATION_STRATEGIES_V1`: `SUPPORTED_ISOLATION_STRATEGIES`.
  - `createTenantView` and `setTenantSession` of `@stratum-hq/mysql`: the scoped
    methods of `MysqlSharedAdapter`.
  - `dropTenantView`: a `DROP VIEW` statement.

  `DELETE /api/v1/tenants/:id` keeps its response, webhook event and audit action.

## 1.9.0

### Minor Changes

- 9800081: Each API that 2.0 removes or changes now emits one `DeprecationWarning` per process, with a code that starts with `STRATUM_`. A constant or a type cannot emit a warning, and `withSchemaTenant` and `createTenantView`, which always throw, emit none. The docs page "Deprecation warnings before 2.0" lists the codes and the replacements. The warning for `new Stratum()` without `adminPool` now goes to `process.emitWarning` and no longer to the logger. `@stratum-hq/lib`, the control plane and the CLI also warn on Node.js below 22.12. `@stratum-hq/core` has the new exports `warnDeprecated` and `warnUnsupportedNode`. `stratum init`, `stratum scaffold docker` and `stratum scaffold env` set `STRATUM_ALLOW_LEGACY_KEY_HASHES` to `false` in the files that they generate. If you generate these files again for a database that has API keys with a legacy hash, rotate the keys first, or set the variable to `true`: the control plane refuses such keys.
- 02912fb: Add custom domains for tenants.

  - `@stratum-hq/lib` has `addTenantDomain`, `verifyTenantDomain`, `removeTenantDomain` and `listTenantDomains`. `exportTenantData` includes the domains of the tenant.
  - `@stratum-hq/core` has the type `TenantDomain`, the schema `TenantDomainNameSchema`, and the errors `TenantDomainConflictError` and `TenantDomainNotFoundError`.
  - Migration 035 creates the table `tenant_domains`. It has the row-level security of `api_keys`. If your Stratum schema has a table of your own with this name, rename it first.
  - Run the migrations before you deploy this version: `exportTenantData` reads the new table. If the login of your `Stratum` instance does not own the tables and you use no `adminPool`, grant it `SELECT, INSERT, UPDATE, DELETE` on `tenant_domains`.
  - Migration 035 applies the control role again, as `stratum db roles --apply` does. On every Stratum table it drops the policies that Stratum did not create, and creates the Stratum policies again. If you added a policy of your own, for example for a reporting login, create it again after the migration.
  - `stratum doctor` checks the policies of the new table.

## 1.8.1

### Patch Changes

- bca4b0c: `createTenant` and `batchCreateTenants` refuse a region that is not active, also when a child inherits it from its parent. Name another region in `region_id` to add a child below a tenant in a draining region. Earlier releases created the tenant in the draining or inactive region.
- bca4b0c: `deleteRegion` throws `RegionInUseError` when a tenant in any status uses the region, and the message no longer says that only active tenants block the delete. Earlier releases returned a raw database error for a suspended, archived or pending tenant.
- bca4b0c: `createPermission` throws `PermissionAlreadyExistsError` for a key that the tenant already has a policy for, and `createRegion` throws `RegionAlreadyExistsError` for a slug that is taken. The control plane answers 409. Earlier releases passed on the raw database error, and the control plane answered 500.

## 1.8.0

### Minor Changes

- ab8752d: Move to zod 4 (`^4.6.6`). zod 3 has no fixed release for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), so `npm audit` reported it for every install of `@stratum-hq/core`.

  What changes for callers:

  - The schemas that `@stratum-hq/core` exports are zod 4 schemas. Code that extends or composes them, or infers types from them, needs zod 4 as well.
  - Array inputs have upper limits: at most 100 conditions on an ABAC policy, at most one entry per event type in a webhook's `events`, and at most 3 entries in a role's `scopes`.
  - Datetime inputs must include seconds, and a time zone offset must be written as `+HH:MM`. `Date.prototype.toISOString()` output is unaffected.
  - The `code` and `message` of each validation issue, in `VALIDATION_ERROR` responses and in `ValidationError` details, are now the values zod 4 reports. For example, a malformed string has `code: "invalid_format"` where it had `invalid_string`. The `path` of each issue is unchanged.
  - UUID fields accept the same values as before: any 8-4-4-4-12 hex string, as the PostgreSQL `uuid` type does.

  `@stratum-hq/control-plane` no longer depends on `zod-to-json-schema`, which it did not use.

## 1.7.0

### Minor Changes

- ad4e3a3: Config overrides keep the sensitive flag of the key. An override of a config key that an ancestor marked sensitive is stored as sensitive, even when the write passes `sensitive: false`. When a tenant stores a key as sensitive, the overrides of that key in its descendants are stored as sensitive in the same transaction. A config write that leaves out `sensitive` keeps the key's current flag; an explicit `sensitive: false` still clears a flag the tenant set itself. A `batchSetConfig` call that names the same key more than once is rolled back. `SetConfigInputSchema` no longer defaults `sensitive` to `false`, so an omitted flag reaches the library as omitted, including through the control plane config routes. `ConfigEditor` sends the flag when it overrides an inherited sensitive key.

  After upgrading, run `stratum.applySensitiveConfigFlags()` once to apply the flag to existing overrides.

## 1.6.0

### Minor Changes

- 99437c5: Sensitive config values are still inherited, but reads of a descendant's config now return them masked: `value: null`, `sensitive: true` and `masked: true`, with `source_tenant_id` naming the tenant that set the value. A tenant's own sensitive values are unchanged.

  - `@stratum-hq/lib`: `resolveConfig`, `getConfigWithInheritance`, `getTenantContext` and `diffConfig` take an optional `ResolveConfigOptions`. Pass `{ revealSensitive: true }` in trusted server code that needs an inherited secret, or `{ viewerTenantId }` to reveal only the values that tenant set.
  - `@stratum-hq/control-plane`: the config, inheritance, diff and context routes reveal an inherited sensitive value only to a key of the tenant that set it. Global keys get the masked entry and can read the value from the owning tenant's own config.
  - `@stratum-hq/react`: `ConfigEditor` and `ConfigInheritanceVisualizer` show a masked value as "Sensitive value set by an ancestor" and never pre-fill it into the edit field.
  - `@stratum-hq/core`: `ResolvedConfigEntry` and `ConfigDiffEntry` gain optional `sensitive` and `masked` fields, and `ResolveConfigOptions` is exported.

  (GHSA-mg93-96h7-h9fq)

### Patch Changes

- 99437c5: `batchSetConfig` is now atomic, as the config inheritance guide documents. Every entry is checked before anything is written. If any key is locked by an active ancestor or is invalid (an empty key, or a value that cannot be stored as JSON), nothing is written and the result has `rolled_back: true`, `succeeded: 0`, and `failed` equal to the number of entries. Every result then has status `error`: the keys that caused the rollback carry their own reason, and the others say they were not applied and name those keys. Previously the unlocked keys of a batch were written and only the locked ones failed. `BatchSetConfigResult` in `@stratum-hq/core` gains the optional `rolled_back` field. (#471)
- 99437c5: Reading an encrypted value under the wrong `STRATUM_ENCRYPTION_KEY` or `STRATUM_HKDF_SALT` now throws a `DecryptionError` (code `DECRYPTION_FAILED`) that says which settings to check, instead of Node's "Unsupported state or unable to authenticate data". The original error is kept as `cause`. A value that is not in the encrypted format also throws `DecryptionError`, and its message still contains "Invalid encrypted value format". `@stratum-hq/core` exports the new error class and code, and `@stratum-hq/lib` re-exports it. Key material validation at startup is unchanged. (#477)
- 99437c5: `suspendTenant` on a tenant with active children now reports "Cannot suspend tenant ...", not "Cannot archive tenant ...". `TenantHasChildrenError` takes an optional action (`"archive"` by default, or `"suspend"`) that names the blocked transition. (#477)

## 1.5.1

### Patch Changes

- b737034: Improve the npm metadata so that npm search finds the packages. Each `description` now starts with the problem the package solves. Each package carries the same multi-tenancy keywords, including `multitenancy`. The `homepage` field now points at the package's page on https://docs.stratum-hq.org instead of a GitHub folder. The first lines of each README link the documentation. No code changes.
- a1bd9aa: Replace em dashes in user-visible text with ordinary punctuation. This touches READMEs, package descriptions, CLI output, control plane startup log messages, the text that `@stratum-hq/create` writes into generated projects, and the assertion messages in `@stratum-hq/test-utils`. The CLI `health` and `migrate` tables now print `no` instead of a dash for an unset flag. No behavior changes.

## 1.5.0

### Minor Changes

- 4c1686a: Region `control_plane_url` input must be an http or https URL without credentials (GHSA-jx2p-pffr-c5gh).

## 1.4.0

### Minor Changes

- 7e9ebcf: Input schemas are now stricter, and the control plane rejects some requests that it accepted before. This is a deliberate tightening. Some of the values that the schemas now reject were valid in PostgreSQL and succeeded before this release.

  The control plane returns `400 VALIDATION_ERROR` for these values:

  - `CreateAbacPolicyInputSchema.priority` must be in the `INTEGER` range, -2147483648 to 2147483647. Before this release, a value outside that range caused a `500`.
  - `GrantConsentInputSchema.expires_at` must be an ISO 8601 datetime with a time zone (`Z` or an offset such as `+02:00`). `POST /api/v1/tenants/:tenantId/consent` returned `201` for these forms before, and now returns `400`:
    - a date without a time, such as `2027-12-31`
    - a datetime without a time zone, such as `2027-12-31T00:00:00`
    - the PostgreSQL special values `infinity` and `epoch`

    Send a full datetime with a time zone, such as `2027-12-31T00:00:00Z`.

  - `RecordUsageInputSchema.quantity` must be at most `Number.MAX_SAFE_INTEGER` (2^53 - 1). Before this release, a quantity from 2^53 up to the `BIGINT` limit (about 9.2e18) succeeded, and a larger quantity caused a `500`.
  - The datetime fields of `GrantConsentInputSchema`, `RecordUsageInputSchema`, `UsageAggregateQuerySchema`, `AuditLogQuerySchema`, and `RecordAuditEventInputSchema` reject year 0000, which PostgreSQL has no value for.

- e7e7b74: Report invalid input as a validation error, not as a server or database error.

  Breaking for some callers: `@stratum-hq/lib` now rejects input that it stored before, and `recordAuditEvent` throws a different error class.

  - `@stratum-hq/lib`: `grantConsent` validates its input with `GrantConsentInputSchema`. It now throws a `ValidationError` and writes no row for:
    - an empty `subject_id` or `purpose`.
    - an `expires_at` that is only a date (`2026-12-31`), or a date and time without a time zone offset (`2026-12-31T00:00:00`). Before, PostgreSQL stored these values, and it read a time without an offset in the time zone of the database session.
    - an `expires_at` that PostgreSQL cannot store, such as `infinity`. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/lib`: `createAbacPolicy` validates its input with `CreateAbacPolicyInputSchema`. It now throws a `ValidationError` and writes no row for:
    - an empty `name`, `resource_type` or `action`, or a condition with an empty `attribute` or an unknown `operator`. Before, the policy was stored.
    - a `priority` that is not an integer from -2147483648 to 2147483647. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/lib`: `recordAuditEvent` now throws a `ValidationError` for invalid input, with the zod issues in `details.issues`. Before, it threw a `ZodError`. A check such as `err instanceof ZodError` no longer matches. Check `err instanceof ValidationError` instead.
  - `@stratum-hq/lib`: `recordAuditEvent` now throws a `ValidationError` for a `sourceIp` that is not an IP address. Before, the call failed with a PostgreSQL error.
  - `@stratum-hq/core`: `RecordAuditEventInputSchema.sourceIp` now accepts only an IPv4 or IPv6 address, with an optional `/prefix` (`203.0.113.7`, `10.0.0.0/8`, `2001:db8::1/128`). This matches the `INET` column. The `source_ip` value that `queryAuditLogs` returns, such as `203.0.113.7/32`, is accepted. The schema rejects an IPv6 zone index (`fe80::1%eth0`) and an IPv4 address with leading zeros (`010.0.0.1`). Before, the schema accepted any string.
  - `@stratum-hq/control-plane`: the error handler identifies a `ZodError` by its shape, so a `ZodError` from another copy of zod now gets a `400 VALIDATION_ERROR` response instead of a `500`.

- 329cb16: Region conflicts now throw typed errors instead of a plain `Error`:

  - `deleteRegion` throws `RegionInUseError` (code `REGION_IN_USE`, status code 409) when active tenants are still assigned to the region.
  - `migrateRegion` throws `RegionNotActiveError` (code `REGION_NOT_ACTIVE`, status code 409) when the target region is not `active`.

  `@stratum-hq/lib` now exports `RegionInUseError` and `RegionNotActiveError`. The thrown class changes from `Error` to these `StratumError` subclasses, so a caller can check the class or the `code`. The error messages do not change.

  The control plane now answers `409` with these codes for `DELETE /api/v1/regions/:id` and `POST /api/v1/tenants/:id/migrate-region`. Before, it answered `500 INTERNAL_SERVER_ERROR`.

- cd7b950: A missing region now gives a typed not-found error. Core adds `RegionNotFoundError` with the code `REGION_NOT_FOUND`. Lib re-exports it, the lib region functions throw it, and `migrateRegion` throws `TenantNotFoundError` for a missing tenant. The control plane answers 404 instead of 500 for these requests.
- 694a3d3: `POST /api/v1/tenants` now removes the schema or database it provisioned when activation of the new tenant fails. Before this change, the storage stayed behind, and purging the pending tenant did not remove it. The tenant stays `pending`, and the response is `TENANT_PROVISIONING_FAILED` with `details.stage` set to `"activation"`. If the removal also fails, `details.storage_removed` is `false`, and an operator must drop the storage by hand. If the activation reports an error but the tenant is `active`, the route returns the active tenant and keeps its storage. If the route cannot read the tenant after the activation error, it also keeps the storage and returns the original error. Check the tenant's status: if it is `pending`, purge it and drop its storage by hand.

  `TenantProvisioningError` has a new optional second argument that names the failed stage. Its `details` now include `stage` (`"provisioning"` or `"activation"`), and `storage_removed` for the activation stage.

- 694a3d3: Add the `tenant.activated` webhook event. `activateTenant` emits it when it moves a pending tenant to `active` (best effort: in rare failure cases around a lost database reply the event can be missed or, with concurrent activations, sent twice). A failed activation emits no event. `TenantEvent.TENANT_ACTIVATED` is the new enum member, and webhooks can now subscribe to it.

### Patch Changes

- 329cb16: Deprecate `TenantEvent.TENANT_PURGED` (`tenant.purged`). `purgeTenant` never emits this event, because the purge erases the event log of the tenant with the tenant itself. A webhook can still subscribe to it, but it receives no delivery. The next major version removes it.

## 1.3.0

### Minor Changes

- dca0826: Create tenants with their own schema or database as pending until provisioned, and drop that storage on purge (GHSA-jhhc-cm2c-jh27).

## 1.2.1

### Patch Changes

- 36f69d8: Fix public input types to use `z.input` instead of `z.infer` so documented happy-path calls type-check.

  Input types such as `CreateTenantInput` and `SetConfigInput` were declared as `z.infer<typeof Schema>` (the schema OUTPUT type), which made every field carrying a Zod `.default()` required at the type level even though the services apply those defaults at runtime. As a result, calls like `stratum.createTenant({ name, slug })` ran correctly but did not compile.

  Every public input and query type in `@stratum-hq/core` now uses `z.input` (the pre-defaults type), so defaulted fields are optional for callers. This is a backward-compatible widening: previously-required fields become optional, and existing callers that pass them still compile. A new `BatchSetConfigEntry` type derives the `batchSetConfig` entry shape from `SetConfigInput` so the batch and single-key config surfaces cannot drift.

## 1.2.0

### Minor Changes

- e57636a: feat: allow recordAuditEvent to set an explicit occurredAt timestamp

  `RecordAuditEventInput` gains an optional `occurredAt` (ISO 8601 datetime string
  or `Date`). When provided it sets the row's `created_at`, so a consumer seeding
  historical or backdated audit events can control the timestamp; when omitted the
  row is stamped `now()` exactly as before, so existing callers are unaffected. The
  value is validated by Zod and an invalid timestamp is rejected before the write.

## 1.1.0

### Minor Changes

- 6c2efa4: feat: add an app-facing audit-write API

  `stratum.recordAuditEvent(input)` lets a consumer append a custom event to
  Stratum's `audit_logs` through the public surface, instead of writing the table
  directly (Stratum owns it and previously exposed only `queryAuditLogs`). The
  input is validated and mapped onto the same write path the internal services
  use, so a recorded event is indistinguishable from one Stratum writes itself and
  is immediately queryable via `queryAuditLogs`:

  ```ts
  const entry = await stratum.recordAuditEvent({
    tenantId,
    actorId,
    actorType: "api_key", // 'api_key' | 'jwt' | 'system'; defaults to 'system'
    action: "invoice.sent",
    resourceType: "invoice",
    resourceId,
    before,
    after,
    metadata,
    sourceIp, // stored in the INET column
  });
  ```

  The row is stamped for `tenantId` and no other tenant, so under SHARED_RLS a
  data-plane reader only ever sees its own tenant's events. `actorType` matches
  the `actor_type` CHECK and `sourceIp` the `source_ip` INET column. New
  `RecordAuditEventInput` type and `RecordAuditEventInputSchema` are exported from
  `@stratum-hq/core` and re-exported from `@stratum-hq/lib`.

- b739673: First-class tenant lifecycle: create, suspend, resume, archive, purge

  `@stratum-hq/lib` gains `suspendTenant`, `resumeTenant`, and `archiveTenant` (as
  tenant-service functions and `Stratum` methods), consolidating the tenant
  lifecycle into an explicit state machine: active to suspended/archived, and
  either back to active or on to a purge. `deleteTenant` is retained as a
  deprecated alias of `archiveTenant`.

  Descendant rules are now defined and tested against Postgres: suspend and
  archive block when a tenant has active children (leaf-first); resume and create
  require an active parent (top-down); purge requires an empty subtree. A
  migration widens the `tenants.status` CHECK constraint to allow `suspended`.

  `@stratum-hq/core` gains the `suspended` tenant status, the `TenantSuspendedError`
  (403) and `InvalidTenantStateError` (409) error classes, and the
  `tenant.suspended`, `tenant.resumed`, `tenant.archived`, and `tenant.purged`
  webhook event types. Suspended tenants are blocked from `getTenant` and excluded
  from subtree listings, matching archived tenants.

- a2a33a7: feat: per-tenant usage metering primitive (FR-58)

  Add `recordUsage` and `aggregateUsage` to `Stratum` for countable per-tenant
  usage events with per-metric aggregation over a half-open time window. Events
  persist to a new `usage_events` table (migration 020) with optional
  idempotency keys and the same fail-closed RLS tenant isolation as migration 019. New core types: `RecordUsageInput`, `UsageEvent`, `UsageAggregate`,
  `UsageAggregateQuery`.

- 4615784: feat: expose typed webhook event-stream listing

  Adds two read methods on the `Stratum` facade so callers can page the webhook
  event stream that previously had no typed listing:
  - `listWebhookEvents({ tenantId, type?, from?, to?, limit?, offset? })` returns
    `WebhookEvent[]` for a single tenant, newest first. The listing is always
    scoped to `tenantId` (a caller can never page another tenant's events),
    optionally narrowed by event type and a `created_at` window, and paginated
    with `limit` (1-100, default 50) and `offset`.
  - `listDeliveriesByEvent(eventId)` returns `WebhookDelivery[]` for a single
    event, newest first.

  `core` gains the `ListWebhookEventsQuery` input type. The existing
  `listWebhookDeliveries` / delivery methods are unchanged.

- 5a2ef97: feat: export a typed `WebhookUrlValidationError` for webhook-URL validation

  Webhook-URL validation (`validateWebhookUrl` / `validateWebhookUrlWithDns`,
  used by `createWebhook`, `updateWebhook`, and `testWebhook`) now throws a typed
  `WebhookUrlValidationError` instead of a plain `Error`. It extends `StratumError`
  with code `WEBHOOK_URL_INVALID` and status 400, so a consumer can turn a rejected
  URL into a 400 with `instanceof WebhookUrlValidationError` (or `instanceof
StratumError`) instead of matching the human-readable message. The class is
  exported from `@stratum-hq/core` and re-exported from `@stratum-hq/lib`. The
  validation logic and messages are unchanged.

## 1.0.0

### Major Changes

- c17b1a5: Remove `MAX_TREE_DEPTH` from the `@stratum-hq/core` public surface (#219, from the #133 v1.0 surface review).

  No depth limit is enforced anywhere in `@stratum-hq/lib` or `@stratum-hq/core`, so exporting the constant advertised a guarantee that does not exist. It is no longer exported. No enforcement was added. If you imported `MAX_TREE_DEPTH`, drop the import; it was never backed by a runtime check.

- c17b1a5: Rename the `TenantContextLegacy` type to `ResolvedTenantContext` (#219, from the #133 v1.0 surface review).

  The 1.0 public surface should carry no "Legacy" name. The flat, resolved per-request tenant context (fields `tenant_id`, `ancestry_path`, `depth`, `resolved_config`, `resolved_permissions`, `isolation_strategy`) is now `ResolvedTenantContext`, which sits with the existing `Resolved*` family and is clearly distinct from the richer object-graph `TenantContext`. The type is renamed at its definition in `@stratum-hq/core`, in the `@stratum-hq/sdk` re-export, and in every internal use. No deprecated alias is kept.

  If you import `TenantContextLegacy` from `@stratum-hq/core` or `@stratum-hq/sdk`, or annotate values from `Stratum.currentTenantContext()` / `Stratum.runWithTenant()` or the SDK/Hono middleware with it, switch to `ResolvedTenantContext`. The shape is unchanged.

### Minor Changes

- c17b1a5: Export the canonical `SUPPORTED_ISOLATION_STRATEGIES` constant from `@stratum-hq/core` (#219, from the #133 v1.0 surface review).

  Previously only the `@deprecated` `SUPPORTED_ISOLATION_STRATEGIES_V1` alias was reachable from the package entry, so the deprecated spelling would have been the sole public name at 1.0. The canonical `SUPPORTED_ISOLATION_STRATEGIES` is now exported; `SUPPORTED_ISOLATION_STRATEGIES_V1` remains as a deprecated alias for one more minor and will be removed in a future major. Migrate imports to the non-deprecated name.

- 5e87692: Unify API-key scope resolution and make scope checks hierarchical (FR-53, #132).

  Two authorization-semantics changes land together:
  - **Hierarchical scopes.** Scope requirements are now checked with a rank
    comparison (`read` < `write` < `admin`) instead of flat set membership, so
    `admin` implies `write` implies `read`. A key minted as `["admin"]` or
    `["write"]` now satisfies the lower-scope routes it previously failed. A new
    `scopeSatisfies(granted, required)` helper in `@stratum-hq/core` is the single
    scope-check primitive; the control-plane authorize middleware uses it. This
    changes same-tenant behavior by scope level only and does not alter any
    cross-tenant boundary.
  - **Single scope source.** `validateApiKey` (the auth boundary) and
    `resolveKeyScopes` now resolve scopes through one `resolveEffectiveScopes`
    function: an assigned role's scopes govern; otherwise the key's own column
    scopes apply; a key with neither defaults to `["read"]`. Previously
    `validateApiKey` read the `api_keys.scopes` column and ignored an assigned
    role, so assigning a role had no effect on control-plane authorization.
    Assigning a role now governs the key's authorization everywhere, which can
    narrow a key whose role is narrower than its column scopes. Keys without a role
    are unaffected.

  Both are breaking changes to authorization behavior; audit any key that carries a
  role alongside column scopes, and mint keys with the scopes the caller actually
  needs. See the migration guide sections 5.2 and 5.3 in `docs/v1.0-api-surface.md`.

### Patch Changes

- b55ae70: Correct and complete package metadata for the npm registry listing.

  Every published package now declares `license` (MIT), `author`, `homepage`, and
  `bugs`. Runtime packages declare `engines` (Node >=20) to match the project's
  support policy; this fixes `@stratum-hq/cli`, which previously declared Node >=18.
  `@stratum-hq/mysql` and `@stratum-hq/mongodb` gain the `keywords` array they were
  missing. No runtime code changes.

- 4adcbb5: Stop shipping test files in published tarballs. tsc-built packages now exclude **tests** directories and .test/.spec files from compilation, so dist and the tarball contain only real package output. The create package, which ships source for its ./matrix export, excludes tests via .npmignore instead. The vitest runner is unaffected and still runs tests from src.

## 0.3.1

### Patch Changes

- c55da6e: Fix `getAncestors` returning an empty or incomplete ancestor chain. `getAncestorIds` assumed ancestry paths include the tenant's own id and sliced off the last element, but paths store only the ancestor chain, so every depth-1 tenant reported zero ancestors and deeper tenants lost their direct parent. `getSelfId` docs corrected to reflect that the last path element is the direct parent.

## 0.3.0

### Minor Changes

- Security hardening release plus ecosystem polish: NestJS ALS context-leak fix, SSRF-safe webhook validation, production JWT/HKDF enforcement, fail-closed ORM adapters, SHA-pinned CI (#84); `create --preset` architecture with ORM-aware generators and Stack Wizard (#85); scaffolded projects now target Next 15 / React 19 / NestJS 11; MIT LICENSE and READMEs shipped in every package; dependency security bumps across the workspace.
