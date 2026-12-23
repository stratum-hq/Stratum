/** The names of the migrations that 2.0 knows. The package holds only the files of 2.x. */

/** The migrations of 1.x. A 1.x database has each name; a new database records each name. */
export const MIGRATIONS_1X: readonly string[] = Object.freeze([
  "001_init.sql",
  "002_schema_isolation.sql",
  "003_db_isolation.sql",
  "004_webhooks.sql",
  "005_audit_logs.sql",
  "006_api_key_scopes.sql",
  "007_sensitive_config.sql",
  "008_api_key_management.sql",
  "009_consent.sql",
  "010_multi_region.sql",
  "011_demo_bootstrap.sql",
  "012_roles.sql",
  "013_api_key_hmac.sql",
  "014_sort_order.sql",
  "015_region_url_encryption.sql",
  "016_migration_alias.sql",
  "017_abac_policies.sql",
  "018_principal_roles.sql",
  "019_rls_policies.sql",
  "020_usage_events.sql",
  "021_tenant_status_suspended.sql",
  "022_roles_name_per_tenant.sql",
  "024_propagate_ancestry_ltree.sql",
  "025_redact_sensitive_config_audit.sql",
  "026_redact_webhook_secret_audit.sql",
  "027_tenant_status_pending.sql",
  "028_ancestry_path_prefix_index.sql",
  "029_tenant_parent_cycle_guard.sql",
  "030_redact_url_credentials_audit.sql",
  "031_subtree_read_scope.sql",
  "032_control_role.sql",
  "033_api_keys_tenant_index.sql",
  "034_restorable_ancestry_trigger.sql",
  "035_tenant_domains.sql",
]);

/** Migration names that an earlier 1.x release recorded and no 1.x file has now. */
export const RENAMED_MIGRATION_NAMES: readonly string[] = Object.freeze(["002_sort_order.sql"]);

/** The one migration from a 1.x schema to the 2.0 schema. Later 2.x migrations count up from it. */
export const SCHEMA_20_MIGRATION = "100_schema_20.sql";
