// An import of an export that 2.0 removed must fail the type check.

// @ts-expect-error 2.0 removed withRlsBypass.
import { withRlsBypass } from "@stratum-hq/db-adapters";
// @ts-expect-error 2.0 removed SequelizeAdapter.
import { SequelizeAdapter } from "@stratum-hq/db-adapters";
// @ts-expect-error 2.0 removed sequelizeWithTenantScope.
import { sequelizeWithTenantScope } from "@stratum-hq/db-adapters";
// @ts-expect-error 2.0 removed drizzleWithTenantScope.
import { drizzleWithTenantScope } from "@stratum-hq/db-adapters";
// @ts-expect-error 2.0 removed withSchemaTenant.
import { withSchemaTenant } from "@stratum-hq/db-adapters";

export { withRlsBypass, SequelizeAdapter, sequelizeWithTenantScope, drizzleWithTenantScope, withSchemaTenant };
