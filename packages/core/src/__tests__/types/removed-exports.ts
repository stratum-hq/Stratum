// Each name that 2.0 removed must fail the type check. A name that comes back
// makes its @ts-expect-error unused, and that also fails the check.
// `npm run typecheck` compiles this file through tsconfig.types.json. It never runs.

import { TenantEvent } from "@stratum-hq/core";

// @ts-expect-error 2.0 removed SUPPORTED_ISOLATION_STRATEGIES_V1.
import { SUPPORTED_ISOLATION_STRATEGIES_V1 } from "@stratum-hq/core";

// @ts-expect-error 2.0 removed TenantEvent.TENANT_PURGED.
export const purged = TenantEvent.TENANT_PURGED;

// @ts-expect-error 2.0 removed the event tenant.purged.
export const purgedName: TenantEvent = "tenant.purged";

export { SUPPORTED_ISOLATION_STRATEGIES_V1 };
